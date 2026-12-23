// Reconciliation of refunds (negative settlement lines), chargebacks, partial settlement and unknown items (S4).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fc from 'fast-check';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { resetReconciliationState } from './helpers/reconReset.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { Dispute } from '../src/models/dispute.js';
import { ReconException } from '../src/models/reconException.js';
import { listByReference } from '../src/repositories/ledgerRepo.js';
import * as ledger from '../src/services/ledgerService.js';
import { reconcile } from '../src/services/reconciliationService.js';
import { computeFees } from '../src/lib/fees.js';
import { buildBankStatement, buildSettlementFile } from '../mockgw/settlement.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
beforeEach(resetReconciliationState);

const dayAfter = (/** @type {number} */ n) =>
  new Date(Date.now() + n * 24 * 3600_000).toISOString().slice(0, 10);
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
let k = 0;

/** A merchant with captured payments, some of them partly refunded through the real refund flow. */
async function history(/** @type {Array<{ amount: number, refunds: number[] }>} */ spec) {
  const m = await registerMerchant(app);
  /** @type {Array<{ p: Awaited<ReturnType<typeof pendingPayment>>, refunds: Array<{ id: string, amount: number }> }>} */
  const out = [];
  for (const s of spec) {
    const p = await pendingPayment(app, m.token, s.amount);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    /** @type {Array<{ id: string, amount: number }>} */
    const refunds = [];
    for (const amount of s.refunds) {
      const r = await request(app)
        .post(`/api/v1/payments/${p.id}/refunds`)
        .set(auth(m.token))
        .set('Idempotency-Key', `rr-${k++}`)
        .send({ amount });
      expect([201, 202]).toContain(r.status);
      await postWebhook(
        app,
        'swiftpay',
        event('refund.processed', {
          currency: 'INR',
          gatewayPaymentId: p.gatewayPaymentId,
          refundId: `gw_${r.body.data.id}`,
          reference: r.body.data.id,
          amount,
        }),
      );
      refunds.push({ id: r.body.data.id, amount });
    }
    out.push({ p, refunds });
  }
  return { ...m, out };
}

/** What the mock gateway would report for exactly this history. */
function sourceFor(
  /** @type {Awaited<ReturnType<typeof history>>['out']} */ out,
  /** @type {{ anomalies?: import('../mockgw/settlement.js').Anomalies, chargebacks?: Array<{ id: string, gatewayPaymentId: string, amount: number }>, refundAt?: number, capturedAt?: number }} */ o = {},
) {
  const now = Date.now();
  const payments = out.map(({ p }) => ({
    id: p.gatewayPaymentId,
    gateway: 'swiftpay',
    reference: p.id,
    amount: p.amount,
    status: 'captured',
    capturedAt: o.capturedAt ?? now,
  }));
  const refunds = out.flatMap(({ p, refunds }) =>
    refunds.map((r) => ({
      id: `gw_${r.id}`,
      gateway: 'swiftpay',
      reference: r.id,
      gatewayPaymentId: p.gatewayPaymentId,
      amount: r.amount,
      processedAt: o.refundAt ?? now,
    })),
  );
  const chargebacks = (o.chargebacks ?? []).map((c) => ({ ...c, gateway: 'swiftpay', at: now }));
  const file = (/** @type {string} */ date) =>
    buildSettlementFile({
      payments,
      refunds,
      chargebacks,
      gateway: 'swiftpay',
      date,
      anomalies: o.anomalies ?? {},
    });
  return {
    getSettlementFile: async (/** @type {{ date: string }} */ { date }) => ({
      rows: file(date).rows,
    }),
    getBankStatement: async (/** @type {{ date: string }} */ { date }) =>
      buildBankStatement(file(date)),
  };
}

const balances = async (/** @type {string} */ merchantId) =>
  Object.fromEntries(
    (await ledger.getBalances(merchantId)).accounts.map((a) => [a.account, a.balance]),
  );
const net = (/** @type {Awaited<ReturnType<typeof listByReference>>} */ entries) =>
  entries
    .flatMap((e) => e.lines)
    .filter((l) => l.account === 'gateway_receivable')
    .reduce((s, l) => s + (l.side === 'debit' ? l.amount : -l.amount), 0);

describe('refunds in the settlement', () => {
  it('a refund line reduces the payout: bank gets payments minus refunds and the receivable returns to zero', async () => {
    const m = await history([{ amount: 100000, refunds: [30000] }]);
    const summary = await reconcile({
      source: sourceFor(m.out),
      gateway: 'swiftpay',
      date: dayAfter(1),
    });
    expect(summary.exceptions).toEqual({});
    const { fee, gst } = computeFees(100000);
    const b = await balances(m.merchantId);
    expect(b.gateway_receivable).toBe(0);
    expect(b.bank).toBe(100000 - fee - gst - 30000);
    const r = await Refund.findById(m.out[0].refunds[0].id);
    expect(r?.settledAt).toBeTruthy();
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });

  it('is idempotent for refund lines too', async () => {
    const m = await history([{ amount: 50000, refunds: [10000, 5000] }]);
    const src = sourceFor(m.out);
    await reconcile({ source: src, gateway: 'swiftpay', date: dayAfter(1) });
    const before = (await ledger.listEntries(m.merchantId, { limit: 100 })).entries.length;
    await reconcile({ source: src, gateway: 'swiftpay', date: dayAfter(1) });
    expect((await ledger.listEntries(m.merchantId, { limit: 100 })).entries.length).toBe(before);
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
  });

  it('a refund processed after its payment was already settled is netted by a later file', async () => {
    const m = await history([{ amount: 80000, refunds: [] }]);
    await reconcile({ source: sourceFor(m.out), gateway: 'swiftpay', date: dayAfter(1) });
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
    const later = await history([]); // unrelated merchant, keeps the helper simple
    void later;
    const r = await request(app)
      .post(`/api/v1/payments/${m.out[0].p.id}/refunds`)
      .set(auth(m.token))
      .set('Idempotency-Key', `rr-${k++}`)
      .send({ amount: 20000 });
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        currency: 'INR',
        gatewayPaymentId: m.out[0].p.gatewayPaymentId,
        refundId: `gw_${r.body.data.id}`,
        reference: r.body.data.id,
        amount: 20000,
      }),
    );
    expect((await balances(m.merchantId)).gateway_receivable).toBe(-20000); // the gateway paid the customer out of our money
    const withRefund = [{ p: m.out[0].p, refunds: [{ id: r.body.data.id, amount: 20000 }] }];
    // The later file lists only the refund (the payment was settled in an earlier file, outside this file's window).
    const src = sourceFor(withRefund, { refundAt: Date.now() + 24 * 3600_000 });
    const file = async (/** @type {{ date: string }} */ i) => ({
      rows: (await src.getSettlementFile(i)).rows.filter((x) => x.kind === 'refund'),
    });
    const bank = async (/** @type {{ date: string }} */ i) => ({
      gateway: 'swiftpay',
      date: i.date,
      amount: (await file(i)).rows.reduce((s, x) => s + x.netAmount, 0),
      reference: `batch:swiftpay:${i.date}`,
    });
    const sum = await reconcile({
      source: { getSettlementFile: file, getBankStatement: bank },
      gateway: 'swiftpay',
      date: dayAfter(2),
    });
    expect(sum.exceptions).toEqual({});
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
  });

  it('a refund line for a refund we never processed is raised, not booked', async () => {
    const m = await history([{ amount: 40000, refunds: [] }]);
    const ghost = { p: m.out[0].p, refunds: [{ id: 'ffffffffffffffffffffffff', amount: 1000 }] };
    const sum = await reconcile({
      source: sourceFor([ghost]),
      gateway: 'swiftpay',
      date: dayAfter(1),
    });
    expect(sum.exceptions.missing_in_ledger).toBe(1);
    expect(
      await ReconException.countDocuments({
        reason: 'missing_in_ledger',
        reference: 'ffffffffffffffffffffffff',
      }),
    ).toBe(1);
    expect((await balances(m.merchantId)).bank ?? 0).toBeGreaterThan(0); // the real payment still settled
    expect(net(await listByReference(m.merchantId, m.out[0].p.id))).toBe(0);
  });

  it('a refund amount that differs from ours is an amount_mismatch and is not booked', async () => {
    const m = await history([{ amount: 60000, refunds: [10000] }]);
    const src = sourceFor(m.out, {
      anomalies: { mismatch: [{ reference: m.out[0].refunds[0].id, delta: -500 }] },
    });
    const sum = await reconcile({ source: src, gateway: 'swiftpay', date: dayAfter(1) });
    expect(sum.exceptions.amount_mismatch).toBe(1);
    expect((await Refund.findById(m.out[0].refunds[0].id))?.settledAt).toBeFalsy();
  });

  it('a processed refund missing from the file is raised as missing_in_settlement', async () => {
    const m = await history([{ amount: 60000, refunds: [10000] }]);
    const src = sourceFor(m.out, { anomalies: { missing: [m.out[0].refunds[0].id] } });
    await reconcile({ source: src, gateway: 'swiftpay', date: dayAfter(1) });
    // The summary counts every merchant's leftovers from earlier tests in this file, so scope the check to this merchant.
    expect(
      await ReconException.countDocuments({
        merchantId: m.merchantId,
        reason: 'missing_in_settlement',
      }),
    ).toBe(1);
    expect(
      await ReconException.countDocuments({
        reason: 'missing_in_settlement',
        reference: m.out[0].refunds[0].id,
      }),
    ).toBe(1);
  });
});

describe('chargebacks and partial settlement', () => {
  it('a chargeback line (negative, no refund of ours) is raised for a human and never auto-booked; the bank total still ties out', async () => {
    const m = await history([{ amount: 90000, refunds: [] }]);
    const gp = m.out[0].p.gatewayPaymentId;
    const sum = await reconcile({
      source: sourceFor(m.out, {
        chargebacks: [{ id: 'cb_1', gatewayPaymentId: gp, amount: 90000 }],
      }),
      gateway: 'swiftpay',
      date: dayAfter(1),
    });
    expect(sum.exceptions.chargeback_unbooked).toBe(1);
    expect(sum.exceptions.bank_total_mismatch).toBeUndefined();
    const ex = await ReconException.findOne({ reason: 'chargeback_unbooked', reference: 'cb_1' });
    expect(ex?.actual).toBe(90000);
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0); // only the payment settled; the dispute is untouched
  });

  it('partial settlement books only what was paid, keeps the rest receivable, and a later file completes it', async () => {
    const m = await history([{ amount: 100000, refunds: [] }]);
    const { fee, gst } = computeFees(100000);
    const netAmount = 100000 - fee - gst;
    const ref = m.out[0].p.id;
    const first = await reconcile({
      source: sourceFor(m.out, { anomalies: { partial: [{ reference: ref, paidNet: 60000 }] } }),
      gateway: 'swiftpay',
      date: dayAfter(1),
    });
    expect(first.exceptions.partial_settlement).toBe(1);
    const p1 = await Payment.findById(ref);
    expect(p1?.settledAt).toBeFalsy();
    expect((await balances(m.merchantId)).bank).toBe(60000);
    expect(net(await listByReference(m.merchantId, ref))).toBe(netAmount - 60000);
    // Re-running the same file adds nothing.
    await reconcile({
      source: sourceFor(m.out, { anomalies: { partial: [{ reference: ref, paidNet: 60000 }] } }),
      gateway: 'swiftpay',
      date: dayAfter(1),
    });
    expect((await balances(m.merchantId)).bank).toBe(60000);
    // A later file pays the remainder.
    const rest = netAmount - 60000;
    const second = await reconcile({
      // The gateway lists the held remainder in the next day's file.
      source: sourceFor(m.out, {
        anomalies: { partial: [{ reference: ref, paidNet: rest }] },
        capturedAt: Date.now() + 24 * 3600_000,
      }),
      gateway: 'swiftpay',
      date: dayAfter(2),
    });
    expect(second.exceptions.partial_settlement).toBeUndefined();
    expect((await Payment.findById(ref))?.settledAt).toBeTruthy();
    expect((await balances(m.merchantId)).bank).toBe(netAmount);
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
  });
});

describe('property: random clean histories with refunds', () => {
  it('after reconciliation every payment’s gateway_receivable nets to zero and every refund is settled', async () => {
    const amountArb = fc.integer({ min: 2000, max: 3_000_000 });
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(amountArb, fc.array(fc.integer({ min: 1, max: 100 }), { maxLength: 3 })),
          { minLength: 1, maxLength: 3 },
        ),
        async (cases) => {
          const spec = cases.map(([amount, shares]) => {
            // Refund up to the whole amount in total, in integer paise.
            let left = amount;
            const refunds = [];
            for (const s of shares) {
              const r = Math.min(left, Math.max(1, Math.floor((amount * s) / 300)));
              if (r > 0) refunds.push(r);
              left -= r;
            }
            return { amount, refunds };
          });
          const m = await history(spec);
          const sum = await reconcile({
            source: sourceFor(m.out),
            gateway: 'swiftpay',
            date: dayAfter(1),
          });
          expect(sum.settled).toBeGreaterThan(0);
          // Other tests in this file leave deliberately unsettled items behind, so look at this merchant only.
          expect(await ReconException.countDocuments({ merchantId: m.merchantId })).toBe(0);
          for (const { p, refunds } of m.out) {
            expect(net(await listByReference(m.merchantId, p.id))).toBe(0);
            for (const r of refunds) expect((await Refund.findById(r.id))?.settledAt).toBeTruthy();
          }
          expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
          expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
        },
      ),
      { numRuns: 10 },
    );
  }, 120000);
});

describe('lost disputes in the settlement (D71)', () => {
  /** A captured payment whose dispute went through the given webhook kinds. */
  async function disputed(/** @type {Array<'opened'|'won'|'lost'>} */ kinds, amount = 40000) {
    const m = await history([{ amount: 100000, refunds: [] }]);
    const p = m.out[0].p;
    const disputeId = `dp_${p.id}`;
    for (const kind of kinds) {
      await postWebhook(
        app,
        'swiftpay',
        event(`dispute.${kind}`, {
          gatewayPaymentId: p.gatewayPaymentId,
          disputeId,
          currency: 'INR',
          amount,
        }),
      );
    }
    return { ...m, p, disputeId };
  }
  const withLine = (
    /** @type {Awaited<ReturnType<typeof disputed>>} */ d,
    /** @type {number} */ amount,
  ) =>
    sourceFor(d.out, {
      chargebacks: [{ id: d.disputeId, gatewayPaymentId: d.p.gatewayPaymentId, amount }],
    });

  it('the chargeback line of a LOST dispute settles it: bank pays out less, receivable and held return to zero, rerun changes nothing', async () => {
    const d = await disputed(['opened', 'lost']);
    const run = () =>
      reconcile({ source: withLine(d, 40000), gateway: 'swiftpay', date: dayAfter(1) });
    const first = await run();
    expect(first.exceptions).toEqual({});
    const { fee, gst } = computeFees(100000);
    const b = await balances(d.merchantId);
    expect([b.gateway_receivable, b.disputes_held, b.bank]).toEqual([
      0,
      0,
      100000 - fee - gst - 40000,
    ]);
    expect((await Dispute.findOne({ merchantId: d.merchantId }))?.settledAt).toBeTruthy();
    const entries = (await ledger.getBalances(d.merchantId)).balanced;
    expect(entries).toBe(true);
    const again = await run();
    expect(again.exceptions).toEqual({});
    expect((await balances(d.merchantId)).bank).toBe(100000 - fee - gst - 40000);
  });

  it('a chargeback line for a dispute still OPEN, WON, of another amount, or unknown is an exception, never booked', async () => {
    for (const [kinds, amount, reason] of /** @type {const} */ ([
      [['opened'], 40000, 'chargeback_unbooked'],
      [['opened', 'won'], 40000, 'chargeback_unbooked'],
      [['opened', 'lost'], 39999, 'amount_mismatch'],
    ])) {
      await resetReconciliationState();
      const d = await disputed([...kinds]);
      const sum = await reconcile({
        source: withLine(d, amount),
        gateway: 'swiftpay',
        date: dayAfter(1),
      });
      expect(sum.exceptions[reason]).toBe(1);
      expect((await Dispute.findOne({ merchantId: d.merchantId }))?.settledAt).toBeFalsy();
    }
  });
});
