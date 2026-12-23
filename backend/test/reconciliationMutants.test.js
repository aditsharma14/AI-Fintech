// reconcile() driven with hand-written settlement rows: every reason code with its exact fields, the settlement keys, the window, counters, rollbacks and concurrency.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { resetReconciliationState } from './helpers/reconReset.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { Dispute } from '../src/models/dispute.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { counterSnapshot } from '../src/lib/metrics.js';
import { computeFees } from '../src/lib/fees.js';
import * as ledger from '../src/services/ledgerService.js';
import { reconcile, listExceptions } from '../src/services/reconciliationService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
beforeEach(resetReconciliationState);
afterEach(() => vi.restoreAllMocks());

const dayAfter = (/** @type {number} */ n) =>
  new Date(Date.now() + n * 24 * 3600_000).toISOString().slice(0, 10);
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
let k = 0;

/** A captured payment, plus refunds taken through the real flow and confirmed by the gateway. */
async function paid(amount = 100000, refunds = /** @type {number[]} */ ([])) {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  /** @type {Array<{ id: string, amount: number }>} */
  const done = [];
  for (const a of refunds) {
    const r = await request(app)
      .post(`/api/v1/payments/${p.id}/refunds`)
      .set(auth(m.token))
      .set('Idempotency-Key', `rm-${k++}`)
      .send({ amount: a });
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        currency: 'INR',
        gatewayPaymentId: p.gatewayPaymentId,
        refundId: `gw_${r.body.data.id}`,
        reference: r.body.data.id,
        amount: a,
      }),
    );
    done.push({ id: r.body.data.id, amount: a });
  }
  return { ...m, p, refunds: done };
}

/** @typedef {import('../mockgw/settlement.js').SettlementRow} Row */
/** @param {{ gatewayPaymentId: string, id: string, amount: number }} p @param {Partial<Row>} [over] @returns {Row} */
function payRow(p, over = {}) {
  const { fee, gst } = computeFees(p.amount);
  return {
    kind: 'payment',
    gatewayPaymentId: p.gatewayPaymentId,
    reference: p.id,
    grossAmount: p.amount,
    fee,
    gst,
    netAmount: p.amount - fee - gst,
    ...over,
  };
}
/** @param {string} gatewayPaymentId @param {string} reference @param {number} amount @param {Partial<Row>} [over] @returns {Row} */
const negRow = (gatewayPaymentId, reference, amount, over = {}) => ({
  kind: 'refund',
  gatewayPaymentId,
  reference,
  grossAmount: -amount,
  fee: 0,
  gst: 0,
  netAmount: -amount,
  ...over,
});
/** The bank pays exactly what the file says unless told otherwise. @param {Row[]} rows @param {number} [bank] */
const source = (rows, bank) => ({
  getSettlementFile: async () => ({ rows }),
  getBankStatement: async () => ({
    amount: bank ?? rows.reduce((s, r) => s + (r.paidNet ?? r.netAmount), 0),
    reference: 'bank-ref',
  }),
});
const run = (
  /** @type {Row[]} */ rows,
  date = dayAfter(1),
  bank = /** @type {number | undefined} */ (undefined),
) => reconcile({ source: source(rows, bank), gateway: 'swiftpay', date });
const exceptionsOf = (/** @type {string} */ reason) =>
  ReconException.find({ reason: /** @type {any} */ (reason), gateway: 'swiftpay' }).lean();
const keys = async (/** @type {string} */ merchantId) =>
  (await JournalEntry.find({ merchantId }).lean()).map((e) => e.idempotencyKey).sort();

describe('payment lines', () => {
  it.each(['captured', 'partially_refunded', 'refunded'])(
    'settles a payment that is %s',
    async (status) => {
      const m = await paid(
        100000,
        status === 'captured' ? [] : status === 'refunded' ? [100000] : [10000],
      );
      expect((await Payment.findById(m.p.id))?.status).toBe(status);
      const rows = [payRow(m.p)];
      const summary = await run(rows);
      expect(summary.settled).toBe(1);
      expect(summary.exceptions.missing_in_ledger).toBeUndefined();
    },
  );

  it('a row without a kind is a payment row', async () => {
    const m = await paid(20000);
    const bare = /** @type {Row} */ ({ ...payRow(m.p), kind: undefined });
    expect((await run([bare])).settled).toBe(1);
  });

  it('a payment we never captured is missing_in_ledger with no merchant and the file amount', async () => {
    const unknown = { id: 'x'.repeat(24), gatewayPaymentId: 'gw_unknown_1', amount: 7000 };
    await run([payRow(unknown)]);
    const [ex] = await exceptionsOf('missing_in_ledger');
    expect(ex).toMatchObject({ reference: 'x'.repeat(24), actual: 7000 });
    expect(ex.merchantId).toBeUndefined();
  });

  it('a wrong gross amount is amount_mismatch with both amounts and the payment id', async () => {
    const m = await paid(50000);
    await run([payRow(m.p, { grossAmount: 49999 })]);
    const [ex] = await exceptionsOf('amount_mismatch');
    expect(ex).toMatchObject({ reference: m.p.id, expected: 50000, actual: 49999 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
  });

  it('wrong fees are fee_mismatch with expected and actual fee+gst', async () => {
    const m = await paid(50000);
    const { fee, gst } = computeFees(50000);
    await run([payRow(m.p, { fee: fee + 7, gst })]);
    const [ex] = await exceptionsOf('fee_mismatch');
    expect(ex).toMatchObject({ reference: m.p.id, expected: fee + gst, actual: fee + gst + 7 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
    expect((await Payment.findById(m.p.id))?.settledAt).toBeUndefined();
  });

  it('a duplicated row is raised once, with the file amount, and settles once', async () => {
    const m = await paid(30000);
    const summary = await run([payRow(m.p), payRow(m.p)]);
    expect(summary.settled).toBe(1);
    const [ex] = await exceptionsOf('duplicate_row');
    expect(ex).toMatchObject({ reference: m.p.id, actual: 30000 });
  });

  it('two different problems become two exception documents', async () => {
    const a = await paid(10000);
    const b = await paid(20000);
    await run([payRow(a.p, { grossAmount: 1 }), payRow(b.p, { grossAmount: 2 })]);
    expect(
      await ReconException.countDocuments({ reason: 'amount_mismatch', gateway: 'swiftpay' }),
    ).toBe(2);
  });
});

describe('what the bank paid', () => {
  it.each([
    ['more than is owed', (/** @type {number} */ n) => n + 1],
    ['nothing', () => 0],
    ['a negative amount', () => -5],
  ])('%s is amount_mismatch and books nothing', async (_n, paidOf) => {
    const m = await paid(100000);
    const net = payRow(m.p).netAmount;
    await run([payRow(m.p, { paidNet: paidOf(net) })]);
    const [ex] = await exceptionsOf('amount_mismatch');
    expect(ex).toMatchObject({ reference: m.p.id, expected: net, actual: paidOf(net) });
    expect(String(ex.merchantId)).toBe(m.merchantId);
    expect((await Payment.findById(m.p.id))?.settledNet ?? 0).toBe(0);
  });

  it('exactly what is owed settles in full under the plain key', async () => {
    const m = await paid(100000);
    const row = payRow(m.p);
    expect((await run([payRow(m.p, { paidNet: row.netAmount })])).settled).toBe(1);
    expect(await keys(m.merchantId)).toContain(`settle:${m.p.id}`);
  });

  it('a partial payout books the part under a dated key, is flagged, and a later file completes it under another date', async () => {
    const m = await paid(100000);
    const net = payRow(m.p).netAmount;
    const first = await run([payRow(m.p, { paidNet: 60000 })], dayAfter(1));
    expect(first.settled).toBe(1);
    const [ex] = await exceptionsOf('partial_settlement');
    expect(ex).toMatchObject({ reference: m.p.id, expected: net, actual: 60000 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
    expect((await Payment.findById(m.p.id))?.settledAt).toBeUndefined();
    expect(await keys(m.merchantId)).toContain(`settle:${m.p.id}:${dayAfter(1)}`);

    await run([payRow(m.p, { paidNet: net - 60000 })], dayAfter(2));
    expect((await Payment.findById(m.p.id))?.settledAt).toBeTruthy();
    expect(await keys(m.merchantId)).toContain(`settle:${m.p.id}:${dayAfter(2)}`);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });

  it('replaying a settled file settles nothing and counts the payment as already settled', async () => {
    const m = await paid(40000);
    expect((await run([payRow(m.p)])).settled).toBe(1);
    const again = await run([payRow(m.p)]);
    expect([again.settled, again.alreadySettled]).toEqual([0, 1]);
  });

  it('a payout already booked but not yet recorded on the payment (a crash) is not booked twice', async () => {
    const m = await paid(40000);
    const net = payRow(m.p).netAmount;
    await ledger.post(
      m.merchantId,
      [
        { account: 'bank', side: 'debit', amount: net },
        { account: 'gateway_receivable', side: 'credit', amount: net },
      ],
      { reference: m.p.id, idempotencyKey: `settle:${m.p.id}` },
    );
    const summary = await run([payRow(m.p)]);
    expect(summary.settled).toBe(0);
    expect((await Payment.findById(m.p.id))?.settledNet ?? 0).toBe(0);
  });

  it('two runs racing on one file settle the payment exactly once', async () => {
    const m = await paid(75000);
    const rows = [payRow(m.p)];
    const results = await Promise.allSettled([run(rows), run(rows)]);
    const settled = results.reduce(
      (n, r) => n + (r.status === 'fulfilled' ? r.value.settled : 0),
      0,
    );
    expect(settled).toBe(1);
    expect(
      await JournalEntry.countDocuments({
        merchantId: m.merchantId,
        idempotencyKey: `settle:${m.p.id}`,
      }),
    ).toBe(1);
  });
});

describe('transactions', () => {
  it.each([
    ['settle', 'payment'],
    ['settle_refund', 'refund'],
    ['settle_dispute', 'dispute'],
  ])('a %s runs in its own named transaction and ends its session', async (name, kind) => {
    const before = counterSnapshot('aegis_txn_attempts_total', { name });
    const end = vi.spyOn(mongoose.mongo.ClientSession.prototype, 'endSession');
    const m = await paid(100000, kind === 'refund' ? [20000] : []);
    /** @type {Row[]} */
    let rows = [payRow(m.p)];
    if (kind === 'refund') rows = [negRow(m.p.gatewayPaymentId, m.refunds[0].id, 20000)];
    if (kind === 'dispute') {
      await postWebhook(
        app,
        'swiftpay',
        event('dispute.opened', {
          gatewayPaymentId: m.p.gatewayPaymentId,
          disputeId: `dp_${m.p.id}`,
          currency: 'INR',
          amount: 5000,
        }),
      );
      await postWebhook(
        app,
        'swiftpay',
        event('dispute.lost', {
          gatewayPaymentId: m.p.gatewayPaymentId,
          disputeId: `dp_${m.p.id}`,
          currency: 'INR',
          amount: 5000,
        }),
      );
      rows = [negRow(m.p.gatewayPaymentId, `dp_${m.p.id}`, 5000, { kind: 'chargeback' })];
    }
    await run(rows);
    expect(counterSnapshot('aegis_txn_attempts_total', { name })).toBeGreaterThan(before);
    expect(end).toHaveBeenCalled();
  });

  it('a posting that fails leaves no claim behind (payment, refund and dispute)', async () => {
    const m = await paid(100000, [20000]);
    await postWebhook(
      app,
      'swiftpay',
      event('dispute.opened', {
        gatewayPaymentId: m.p.gatewayPaymentId,
        disputeId: `dp_${m.p.id}`,
        currency: 'INR',
        amount: 5000,
      }),
    );
    await postWebhook(
      app,
      'swiftpay',
      event('dispute.lost', {
        gatewayPaymentId: m.p.gatewayPaymentId,
        disputeId: `dp_${m.p.id}`,
        currency: 'INR',
        amount: 5000,
      }),
    );
    vi.spyOn(ledger, 'post').mockRejectedValue(new Error('ledger down'));
    const rows = [
      payRow(m.p),
      negRow(m.p.gatewayPaymentId, m.refunds[0].id, 20000),
      negRow(m.p.gatewayPaymentId, `dp_${m.p.id}`, 5000, { kind: 'chargeback' }),
    ];
    await expect(run(rows)).rejects.toThrow('ledger down');
    expect((await Payment.findById(m.p.id))?.settledAt).toBeUndefined();
    expect((await Payment.findById(m.p.id))?.settledNet ?? 0).toBe(0);
    expect((await Refund.findById(m.refunds[0].id))?.settledAt).toBeUndefined();
    expect(
      (await Dispute.findOne({ gatewayDisputeId: `dp_${m.p.id}` }))?.settledAt,
    ).toBeUndefined();
  });

  it('a refund claimed by another run is not counted twice', async () => {
    const m = await paid(100000, [20000]);
    const rows = [payRow(m.p), negRow(m.p.gatewayPaymentId, m.refunds[0].id, 20000)];
    const results = await Promise.allSettled([run(rows), run(rows)]);
    expect(
      await JournalEntry.countDocuments({
        merchantId: m.merchantId,
        idempotencyKey: `settle-refund:${m.refunds[0].id}`,
      }),
    ).toBe(1);
    const settled = results.reduce(
      (n, r) => n + (r.status === 'fulfilled' ? r.value.settled : 0),
      0,
    );
    expect(settled).toBe(2); // one payment, one refund, however the two runs interleaved
  });
});

describe('refund lines', () => {
  it('a refund that is not processed is missing_in_ledger, with its merchant and the amount', async () => {
    const m = await paid(100000);
    const pending = await request(app)
      .post(`/api/v1/payments/${m.p.id}/refunds`)
      .set(auth(m.token))
      .set('Idempotency-Key', `pend-${k++}`)
      .send({ amount: 3000 });
    await run([negRow(m.p.gatewayPaymentId, pending.body.data.id, 3000)]);
    const [ex] = await exceptionsOf('missing_in_ledger');
    expect(ex).toMatchObject({ reference: pending.body.data.id, actual: 3000 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
  });

  it('a wrong amount is amount_mismatch (positive magnitudes) and the refund is not double-flagged as unlisted', async () => {
    const m = await paid(100000, [20000]);
    const id = m.refunds[0].id;
    const summary = await run([payRow(m.p), negRow(m.p.gatewayPaymentId, id, 19000)]);
    expect(summary.exceptions).toMatchObject({ amount_mismatch: 1 });
    expect(summary.exceptions.missing_in_settlement).toBeUndefined();
    const [ex] = await exceptionsOf('amount_mismatch');
    expect(ex).toMatchObject({ reference: id, expected: 20000, actual: 19000 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
  });

  it('fees on a refund line are fee_mismatch with expected 0', async () => {
    const m = await paid(100000, [20000]);
    const id = m.refunds[0].id;
    await run([negRow(m.p.gatewayPaymentId, id, 20000, { fee: 5, gst: 1 })]);
    const [ex] = await exceptionsOf('fee_mismatch');
    expect(ex).toMatchObject({ reference: id, expected: 0, actual: 6 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
    expect((await Refund.findById(id))?.settledAt).toBeUndefined();
  });

  it('the same refund line twice is duplicate_row, with the amount', async () => {
    const m = await paid(100000, [20000]);
    const line = negRow(m.p.gatewayPaymentId, m.refunds[0].id, 20000);
    await run([payRow(m.p), line, line]);
    const [ex] = await exceptionsOf('duplicate_row');
    expect(ex).toMatchObject({ reference: m.refunds[0].id, actual: 20000 });
  });

  it('a settled refund replayed counts as already settled', async () => {
    const m = await paid(100000, [20000]);
    const rows = [payRow(m.p), negRow(m.p.gatewayPaymentId, m.refunds[0].id, 20000)];
    await run(rows);
    const again = await run(rows);
    expect([again.settled, again.alreadySettled]).toEqual([0, 2]);
  });

  it('a processed refund the file leaves out is missing_in_settlement', async () => {
    const m = await paid(100000, [20000]);
    await run([payRow(m.p)]);
    const [ex] = await exceptionsOf('missing_in_settlement');
    expect(ex).toMatchObject({ reference: m.refunds[0].id, expected: 20000 });
    expect(String(ex.merchantId)).toBe(m.merchantId);
  });
});

describe('chargeback lines', () => {
  /** @param {string[]} kinds */
  async function disputed(kinds) {
    const m = await paid(100000);
    const disputeId = `dp_${m.p.id}`;
    for (const kind of kinds)
      await postWebhook(
        app,
        'swiftpay',
        event(`dispute.${kind}`, {
          gatewayPaymentId: m.p.gatewayPaymentId,
          disputeId,
          currency: 'INR',
          amount: 40000,
        }),
      );
    return { ...m, disputeId };
  }
  const line = (/** @type {Awaited<ReturnType<typeof disputed>>} */ d, amount = 40000) =>
    negRow(d.p.gatewayPaymentId, d.disputeId, amount, { kind: 'chargeback' });

  it('settles a lost dispute once, keyed by the dispute, and a replay counts as already settled', async () => {
    const d = await disputed(['opened', 'lost']);
    const first = await run([payRow(d.p), line(d)]);
    expect([first.settled, first.alreadySettled]).toEqual([2, 0]);
    const dispute = await Dispute.findOne({ gatewayDisputeId: d.disputeId });
    expect(await keys(d.merchantId)).toContain(`settle-dispute:${dispute?._id}`);
    const again = await run([payRow(d.p), line(d)]);
    expect([again.settled, again.alreadySettled]).toEqual([0, 2]);
  });

  it('settles only the dispute named by the line, never another one', async () => {
    const other = await disputed(['opened', 'lost']);
    const d = await disputed(['opened', 'lost']);
    await run([payRow(d.p), line(d)]);
    expect((await Dispute.findOne({ gatewayDisputeId: d.disputeId }))?.settledAt).toBeTruthy();
    expect(
      (await Dispute.findOne({ gatewayDisputeId: other.disputeId }))?.settledAt,
    ).toBeUndefined();
  });

  it('a lost dispute of another amount is amount_mismatch with both amounts and its merchant', async () => {
    const d = await disputed(['opened', 'lost']);
    await run([line(d, 39000)]);
    const [ex] = await exceptionsOf('amount_mismatch');
    expect(ex).toMatchObject({ reference: d.disputeId, expected: 40000, actual: 39000 });
    expect(String(ex.merchantId)).toBe(d.merchantId);
  });

  it('an unknown dispute is chargeback_unbooked, owned by whoever owns the payment it names', async () => {
    const d = await disputed([]);
    await run([line(d)]);
    const [ex] = await exceptionsOf('chargeback_unbooked');
    expect(ex).toMatchObject({ reference: d.disputeId, actual: 40000 });
    expect(String(ex.merchantId)).toBe(d.merchantId);
  });

  it('a dispute that is still open is chargeback_unbooked, owned by the dispute merchant', async () => {
    const d = await disputed(['opened']);
    await run([line(d)]);
    const [ex] = await exceptionsOf('chargeback_unbooked');
    expect(String(ex.merchantId)).toBe(d.merchantId);
  });
});

describe('the window and the bank total', () => {
  it('flags a captured payment the file omits only when it was captured inside the window the file covers', async () => {
    const m = await paid(10000);
    await run([], dayAfter(1)); // the file covers "today": the payment belongs in it
    expect((await exceptionsOf('missing_in_settlement')).map((e) => e.reference)).toContain(m.p.id);
    await ReconException.deleteMany({});
    await run([], dayAfter(3)); // a file for three days from now covers a day this payment was not captured in
    expect((await exceptionsOf('missing_in_settlement')).map((e) => e.reference)).not.toContain(
      m.p.id,
    );
  });

  it('a refund processed outside the covered day is not expected in the file either', async () => {
    const m = await paid(100000, [20000]);
    await run([], dayAfter(3));
    expect((await exceptionsOf('missing_in_settlement')).map((e) => e.reference)).not.toContain(
      m.refunds[0].id,
    );
  });

  it('a bank total that differs from the file is bank_total_mismatch with both totals', async () => {
    const m = await paid(10000);
    const row = payRow(m.p);
    await run([row], dayAfter(1), row.netAmount - 1);
    const [ex] = await exceptionsOf('bank_total_mismatch');
    expect(ex).toMatchObject({
      reference: 'bank-ref',
      expected: row.netAmount,
      actual: row.netAmount - 1,
    });
  });
});

describe('listExceptions', () => {
  it("returns one merchant's exceptions of one status, newest first, at most 200", async () => {
    const merchantId = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    const docs = Array.from({ length: 205 }, (_, i) => ({
      merchantId,
      gateway: 'swiftpay',
      date: '2026-01-01',
      reason: 'amount_mismatch',
      reference: `ref-${String(i).padStart(3, '0')}`,
      status: 'open',
    }));
    await ReconException.insertMany(docs);
    await ReconException.insertMany([
      {
        merchantId,
        gateway: 'swiftpay',
        date: '2026-01-01',
        reason: 'amount_mismatch',
        reference: 'resolved-one',
        status: 'resolved',
      },
      {
        merchantId: other,
        gateway: 'swiftpay',
        date: '2026-01-01',
        reason: 'amount_mismatch',
        reference: 'someone-else',
        status: 'open',
      },
    ]);
    const open = await listExceptions(String(merchantId), 'open');
    expect(open).toHaveLength(200);
    expect(open[0].reference).toBe('ref-204');
    expect(open[199].reference).toBe('ref-005');
    expect(
      open.every((e) => e.status === 'open' && String(e.merchantId) === String(merchantId)),
    ).toBe(true);
    expect((await listExceptions(String(merchantId), 'resolved')).map((e) => e.reference)).toEqual([
      'resolved-one',
    ]);
  });
});
