// Three-way reconciliation: settlement file vs ledger vs bank statement; matches post settlement entries, the rest become exceptions.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fc from 'fast-check';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { ReconException } from '../src/models/reconException.js';
import { listByReference } from '../src/repositories/ledgerRepo.js';
import * as ledger from '../src/services/ledgerService.js';
import { reconcile } from '../src/services/reconciliationService.js';
import { buildBankStatement, buildSettlementFile } from '../mockgw/settlement.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
// reconcile() looks at every captured, unsettled payment of the gateway, so what one test leaves behind would show up as an
// exception in another when the order changes (--sequence.shuffle). Each test starts with nothing pending.
beforeEach(async () => {
  await Payment.updateMany({ settledAt: { $exists: false } }, { $set: { settledAt: new Date() } });
  await ReconException.deleteMany({});
});

const tomorrow = () => new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** Captures N payments for a fresh merchant. */
async function capturedPayments(/** @type {number[]} */ amounts) {
  const m = await registerMerchant(app);
  const out = [];
  for (const amount of amounts) {
    const p = await pendingPayment(app, m.token, amount);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    out.push(p);
  }
  return { ...m, payments: out };
}

/** A source that behaves like the mock gateway would for exactly these payments. */
function sourceFor(
  /** @type {Array<{ id: string, gatewayPaymentId: string, amount: number }>} */ ps,
  /** @type {import('../mockgw/settlement.js').Anomalies} */ anomalies = {},
) {
  const gwPayments = ps.map((p) => ({
    id: p.gatewayPaymentId,
    gateway: 'swiftpay',
    reference: p.id,
    amount: p.amount,
    status: 'captured',
    capturedAt: Date.now(),
  }));
  const file = (/** @type {string} */ date) =>
    buildSettlementFile({ payments: gwPayments, gateway: 'swiftpay', date, anomalies });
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

describe('clean data', () => {
  it('settles every payment: bank receives the net, gateway_receivable returns to zero, nothing is raised', async () => {
    const m = await capturedPayments([100000, 49900, 12345]);
    const summary = await reconcile({
      source: sourceFor(m.payments),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    expect(summary.settled).toBe(3);
    expect(summary.exceptions).toEqual({});
    const b = await balances(m.merchantId);
    expect(b.gateway_receivable).toBe(0);
    expect(b.bank).toBeGreaterThan(0);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });

  it('is idempotent: running again settles nothing new and posts nothing', async () => {
    const m = await capturedPayments([20000]);
    const src = sourceFor(m.payments);
    await reconcile({ source: src, gateway: 'swiftpay', date: tomorrow() });
    const before = (await ledger.listEntries(m.merchantId, { limit: 50 })).entries.length;
    const again = await reconcile({ source: src, gateway: 'swiftpay', date: tomorrow() });
    expect(again.settled).toBe(0);
    expect((await ledger.listEntries(m.merchantId, { limit: 50 })).entries.length).toBe(before);
  });

  it('property: for random clean batches, gateway_receivable of every settled payment nets to zero', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 100, max: 5_000_000 }), { minLength: 1, maxLength: 4 }),
        async (amounts) => {
          const m = await capturedPayments(amounts);
          await reconcile({ source: sourceFor(m.payments), gateway: 'swiftpay', date: tomorrow() });
          for (const p of m.payments) {
            const entries = await listByReference(m.merchantId, p.id);
            const net = entries
              .flatMap((e) => e.lines)
              .filter((l) => l.account === 'gateway_receivable')
              .reduce((s, l) => s + (l.side === 'debit' ? l.amount : -l.amount), 0);
            expect(net).toBe(0);
          }
          expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
          expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
        },
      ),
      { numRuns: 8 },
    );
  });
});

describe('exceptions', () => {
  it('missing from the file: raised as missing_in_settlement, not settled, plus a bank total mismatch', async () => {
    const m = await capturedPayments([10000, 20000]);
    const summary = await reconcile({
      source: sourceFor(m.payments, { missing: [m.payments[0].id] }),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    expect(summary.settled).toBe(1);
    expect(summary.exceptions).toMatchObject({ missing_in_settlement: 1, bank_total_mismatch: 1 });
    expect((await Payment.findById(m.payments[0].id))?.settledAt).toBeUndefined();
    const ex = await ReconException.findOne({
      reason: 'missing_in_settlement',
      reference: m.payments[0].id,
    });
    expect(String(ex?.merchantId)).toBe(m.merchantId);
  });

  it('duplicate row: second copy raised as duplicate_row and settled only once', async () => {
    const m = await capturedPayments([30000]);
    const summary = await reconcile({
      source: sourceFor(m.payments, { duplicate: [m.payments[0].id] }),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    expect(summary.settled).toBe(1);
    expect(summary.exceptions).toMatchObject({ duplicate_row: 1 });
    expect((await balances(m.merchantId)).gateway_receivable).toBe(0);
  });

  it('amount mismatch: not settled, raised with expected and actual', async () => {
    const m = await capturedPayments([40000]);
    const summary = await reconcile({
      source: sourceFor(m.payments, { mismatch: [{ reference: m.payments[0].id, delta: 500 }] }),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    expect(summary.settled).toBe(0);
    expect(summary.exceptions).toMatchObject({ amount_mismatch: 1 });
    const ex = await ReconException.findOne({
      reason: 'amount_mismatch',
      reference: m.payments[0].id,
    });
    expect([ex?.expected, ex?.actual]).toEqual([40000, 40500]);
    expect((await balances(m.merchantId)).bank ?? 0).toBe(0);
  });

  it('a row for a payment we never captured: missing_in_ledger', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 15000); // still pending: gateway says captured, our books do not
    const summary = await reconcile({
      source: sourceFor([p]),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    expect(summary.exceptions).toMatchObject({ missing_in_ledger: 1 });
    expect((await balances(m.merchantId)).bank ?? 0).toBe(0);
  });

  it('re-running does not duplicate exceptions', async () => {
    const m = await capturedPayments([40000]);
    const src = sourceFor(m.payments, { mismatch: [{ reference: m.payments[0].id, delta: 1 }] });
    await reconcile({ source: src, gateway: 'swiftpay', date: tomorrow() });
    await reconcile({ source: src, gateway: 'swiftpay', date: tomorrow() });
    expect(
      await ReconException.countDocuments({
        reason: 'amount_mismatch',
        reference: m.payments[0].id,
      }),
    ).toBe(1);
  });
});

describe('API', () => {
  it("lists the merchant's own open exceptions only, and an exception can be resolved", async () => {
    const a = await capturedPayments([10000]);
    const b = await capturedPayments([10000]);
    await reconcile({
      source: sourceFor([...a.payments, ...b.payments], {
        mismatch: [{ reference: a.payments[0].id, delta: 7 }],
      }),
      gateway: 'swiftpay',
      date: tomorrow(),
    });
    const list = await request(app).get('/api/v1/reconciliation/exceptions').set(auth(a.token));
    expect(list.status).toBe(200);
    expect(list.body.data.map((/** @type {{reference: string}} */ e) => e.reference)).toEqual([
      a.payments[0].id,
    ]);
    expect(
      (await request(app).get('/api/v1/reconciliation/exceptions').set(auth(b.token))).body.data,
    ).toHaveLength(0);
    const id = list.body.data[0].id;
    expect(
      (
        await request(app)
          .post(`/api/v1/reconciliation/exceptions/${id}/resolve`)
          .set(auth(b.token))
          .send({ note: 'x' })
      ).status,
    ).toBe(404);
    const done = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${id}/resolve`)
      .set(auth(a.token))
      .send({ note: 'gateway corrected the file' });
    expect(done.body.data.status).toBe('resolved');
    expect(
      (await request(app).get('/api/v1/reconciliation/exceptions').set(auth(a.token))).body.data,
    ).toHaveLength(0);
  });
});
