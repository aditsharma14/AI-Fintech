// What a person is told while refunds are stopped must be about the real reason, in the units the screen uses (audit round 6, batch B: R1, R2, S1, R5).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** @param {Record<string, string>} auth @param {string} id @param {number} [amount] */
const askRefund = (auth, id, amount = 20000) =>
  request(app)
    .post(`/api/v1/payments/${id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

async function captured() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, auth, p };
}

/** @param {{ gatewayPaymentId: string }} p @param {Record<string, unknown>} data */
const deliver = (p, data) =>
  postWebhook(
    app,
    'swiftpay',
    event('refund.processed', { gatewayPaymentId: p.gatewayPaymentId, currency: 'INR', ...data }),
  );

/** @param {Record<string, string>} auth @param {string} id */
const detail = async (auth, id) =>
  (await request(app).get(`/api/v1/payments/${id}`).set(auth)).body.data;

/** A refund of ours the gateway rejected and then confirmed: a refund_after_release review. */
async function releasedAndConfirmed(amount = 500) {
  const c = await captured();
  gateway.setRefundMode('reject');
  await askRefund(c.auth, c.p.id, 20000);
  gateway.setRefundMode('ok');
  const own = await Refund.findOne({ paymentId: c.p.id });
  await deliver(c.p, { refundId: 'gwr_r', reference: String(own?._id), amount });
  return { ...c, own };
}

describe('the stop on refunds names its real reason (R1)', () => {
  it.each([
    ['refund_unknown', 'a refund the gateway made that none of ours match'],
    ['refund_after_release', 'a refund we had released that the gateway confirmed'],
    ['refund_repeated', 'a second refund the gateway reported'],
  ])('%s: the payment says so and the refusal says so', async (reason, phrase) => {
    const c = await captured();
    await ReconException.create({
      merchantId: c.m.merchantId,
      gateway: 'swiftpay',
      date: '2026-12-25',
      reason: /** @type {'refund_unknown'} */ (reason),
      reference: `k:${randomUUID()}`,
      paymentId: c.p.id,
      status: 'open',
    });
    expect((await detail(c.auth, c.p.id)).reviewReason).toBe(reason);
    const res = await askRefund(c.auth, c.p.id, 100);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_UNDER_REVIEW');
    expect(res.body.error.message).toContain(phrase);
    expect(res.body.error.message).not.toMatch(/dispute/i);
    expect(res.body.error.message).toContain('Reconciliation');
  });

  it('a dispute anomaly still says dispute, and a payment with nothing open has no reason', async () => {
    const c = await captured();
    expect((await detail(c.auth, c.p.id)).reviewReason).toBeNull();
    await ReconException.create({
      merchantId: c.m.merchantId,
      gateway: 'swiftpay',
      date: '2026-12-25',
      reason: 'dispute_anomaly',
      reference: c.p.id,
      paymentId: c.p.id,
      status: 'open',
    });
    expect((await detail(c.auth, c.p.id)).reviewReason).toBe('dispute_anomaly');
    expect((await askRefund(c.auth, c.p.id, 100)).body.error.message).toContain('dispute');
  });
});

describe('notes are written in the units the screen uses (R2)', () => {
  it('a refund confirmed after release gives rupees, with both amounts', async () => {
    const c = await releasedAndConfirmed(500);
    const ex = await ReconException.findOne({ paymentId: c.p.id });
    expect(ex?.note).toBe(
      'the gateway confirmed a refund we had released or seen rejected: we asked for ₹200.00, the gateway made ₹5.00; it can be booked',
    );
  });

  it('another currency is written with its own code, and what is left in rupees', async () => {
    const c = await captured();
    gateway.setRefundMode('reject');
    await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const own = await Refund.findOne({ paymentId: c.p.id });
    await deliver(c.p, {
      refundId: 'gwr_u',
      reference: String(own?._id),
      amount: 500,
      currency: 'USD',
    });
    expect((await ReconException.findOne({ paymentId: c.p.id }))?.note).toBe(
      "the gateway confirmed a refund we had released or seen rejected: we asked for ₹200.00, the gateway made 5.00 USD; the figures differ from the payment's, so it cannot be booked as a refund",
    );
  });

  it('a held refund says both figures in rupees, not "amount 7000 != 20000"', async () => {
    const c = await captured();
    gateway.setRefundMode('timeout_before_processing');
    await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const own = await Refund.findOne({ paymentId: c.p.id });
    gateway.refunds.set(String(own?._id), { refundId: 'gwr_h', amount: 7000 });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    const ex = await ReconException.findOne({ reference: String(own?._id) });
    expect(ex?.note).toBe('the gateway refunded ₹70.00 and we asked for ₹200.00');
  });
});

describe('each review says which payment it is about (R5)', () => {
  it('refund reviews, held captures and dispute anomalies all carry the payment id', async () => {
    const c = await releasedAndConfirmed();
    await ReconException.create({
      merchantId: c.m.merchantId,
      gateway: 'swiftpay',
      date: '2026-12-25',
      reason: 'capture_mismatch',
      reference: c.p.id,
      status: 'open',
    });
    const list = (
      await request(app).get('/api/v1/reconciliation/exceptions?status=open').set(c.auth)
    ).body.data;
    expect(list).toHaveLength(2);
    for (const e of list) expect(e.paymentId).toBe(c.p.id);
    const none = await captured();
    await ReconException.create({
      merchantId: none.m.merchantId,
      gateway: 'swiftpay',
      date: '2026-12-25',
      reason: 'amount_mismatch',
      reference: 'row-7',
      status: 'open',
    });
    const other = (
      await request(app).get('/api/v1/reconciliation/exceptions?status=open').set(none.auth)
    ).body.data;
    expect(other[0].paymentId).toBeNull();
  });
});
