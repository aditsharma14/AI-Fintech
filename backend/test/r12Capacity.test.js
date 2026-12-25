// A "recorded elsewhere" answer is only as good as the payment's capacity when it was given: it is checked for refund mismatches too, and it is reopened when capacity comes back.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { ReconException } from '../src/models/reconException.js';
import { Payment } from '../src/models/payment.js';
import { cancelReservation } from '../src/services/refundService.js';
import { backfillReviewPayments } from '../src/db/reviewPayments.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);
beforeEach(() => gateway.setRefundMode('ok'));

/** @param {Record<string, string>} auth @param {unknown} id @param {Record<string, unknown>} body */
const resolve = (auth, id, body) =>
  request(app).post(`/api/v1/reconciliation/exceptions/${id}/resolve`).set(auth).send(body);

/** @param {Record<string, string>} auth @param {string} id @param {number} amount */
const askRefund = (auth, id, amount) =>
  request(app)
    .post(`/api/v1/payments/${id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

async function captured(amount = 50000) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const open = () => ReconException.find({ paymentId: p.id, status: 'open' });
  return { m, auth, p, open };
}

/** @param {Awaited<ReturnType<typeof captured>>} c @param {Record<string, unknown>} over */
const gatewayRefund = (c, over) =>
  postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      gatewayPaymentId: c.p.gatewayPaymentId,
      refundId: 'gwr_cap',
      reference: 'not_ours',
      amount: 20000,
      currency: 'INR',
      ...over,
    }),
  );

describe('gap 1: a refund mismatch names its payment, so recorded_elsewhere is checked and refunds stop', () => {
  it('the gateway made 15000 of 20000 asked: recorded_elsewhere is refused and points to book_gateway_amount', async () => {
    const c = await captured();
    const ask = await askRefund(c.auth, c.p.id, 20000);
    await gatewayRefund(c, { reference: ask.body.data.id, amount: 15000 });
    const [ex] = await c.open();
    expect(ex?.reason).toBe('refund_mismatch');
    expect(String(ex?.paymentId)).toBe(c.p.id);
    const res = await resolve(c.auth, ex?.id, {
      note: 'done by hand',
      outcome: 'recorded_elsewhere',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_COULD_BE_BOOKED');
    expect(res.body.error.message).toContain('book_gateway_amount');
    expect(await c.open()).toHaveLength(1);
  });

  it('it fits once our own reservation is given back: ask 50000, the gateway made 40000', async () => {
    const c = await captured();
    const ask = await askRefund(c.auth, c.p.id, 50000);
    await gatewayRefund(c, { reference: ask.body.data.id, amount: 40000 });
    const [ex] = await c.open();
    const res = await resolve(c.auth, ex?.id, { note: 'by hand', outcome: 'recorded_elsewhere' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_COULD_BE_BOOKED');
  });

  it('while the mismatch is open, a new refund is refused', async () => {
    const c = await captured();
    const ask = await askRefund(c.auth, c.p.id, 20000);
    await gatewayRefund(c, { reference: ask.body.data.id, amount: 15000 });
    expect((await askRefund(c.auth, c.p.id, 1000)).status).toBe(409);
  });
});

describe('gap 2: a refund of ours that held the capacity is rejected, and the answer no longer holds', () => {
  it('reopens the answer, blocks refunds, and an identical report stays one review', async () => {
    const c = await captured();
    gateway.setRefundMode('timeout_after_processing');
    const ours = await askRefund(c.auth, c.p.id, 40000);
    gateway.setRefundMode('ok');
    await gatewayRefund(c, {});
    const [ex] = await c.open();
    expect(ex?.reason).toBe('refund_unknown');
    const done = await resolve(c.auth, ex?.id, {
      note: 'booked elsewhere',
      outcome: 'recorded_elsewhere',
    });
    expect(done.status).toBe(200);
    expect(await c.open()).toHaveLength(0);

    await cancelReservation(c.m.merchantId, ours.body.data.id);

    const [again] = await c.open();
    expect(again?.reason).toBe('refund_unknown');
    expect(again?.note).toContain('can take this refund again');
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBe(409);
    await gatewayRefund(c, {});
    expect(await c.open()).toHaveLength(1);
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBe(409);
  });

  it('a repeat report runs the same check: the answer holds only while the refund still does not fit', async () => {
    const c = await captured();
    gateway.setRefundMode('timeout_after_processing');
    await askRefund(c.auth, c.p.id, 40000);
    gateway.setRefundMode('ok');
    await gatewayRefund(c, {});
    const [ex] = await c.open();
    await resolve(c.auth, ex?.id, { note: 'elsewhere', outcome: 'recorded_elsewhere' });
    await gatewayRefund(c, {}); // still does not fit: quiet
    expect(await c.open()).toHaveLength(0);
    // Capacity came back some way nothing reopened (simulated by a direct write): the repeat must notice.
    await Payment.collection.updateOne({ _id: oid(c.p.id) }, { $set: { refundPending: 0 } });
    await gatewayRefund(c, {});
    expect(await c.open()).toHaveLength(1);
  });
});

describe('gap 3: a dispute that held the capacity is won', () => {
  it('reopens the answer and blocks refunds', async () => {
    const c = await captured();
    const dispute = (/** @type {string} */ type) =>
      postWebhook(
        app,
        'swiftpay',
        event(type, {
          gatewayPaymentId: c.p.gatewayPaymentId,
          disputeId: 'dp_cap',
          amount: 40000,
          currency: 'INR',
        }),
      );
    await dispute('dispute.opened');
    await gatewayRefund(c, {});
    const [ex] = await c.open();
    expect(ex?.reason).toBe('refund_unknown');
    expect(
      (await resolve(c.auth, ex?.id, { note: 'elsewhere', outcome: 'recorded_elsewhere' })).status,
    ).toBe(200);
    await dispute('dispute.won');
    expect(await c.open()).toHaveLength(1);
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBe(409);
  });
});

describe('gap 1: reviews opened before the payment was named are backfilled', () => {
  it('an open refund mismatch with no payment gets its payment, and refunds stop', async () => {
    const c = await captured();
    const ask = await askRefund(c.auth, c.p.id, 20000);
    await gatewayRefund(c, { reference: ask.body.data.id, amount: 15000 });
    await ReconException.collection.updateMany(
      { reference: ask.body.data.id },
      { $unset: { paymentId: '' } },
    );
    expect(await ReconException.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect(await backfillReviewPayments()).toBeGreaterThanOrEqual(1);
    expect(await ReconException.countDocuments({ paymentId: c.p.id, status: 'open' })).toBe(1);
    expect((await askRefund(c.auth, c.p.id, 1000)).status).toBe(409);
    expect(await backfillReviewPayments()).toBe(0);
  });
});

describe('gap 1: an old review with no payment still finds it through its refund', () => {
  it('recorded_elsewhere is refused before the backfill has run', async () => {
    const c = await captured();
    const ask = await askRefund(c.auth, c.p.id, 20000);
    await gatewayRefund(c, { reference: ask.body.data.id, amount: 15000 });
    await ReconException.collection.updateMany(
      { reference: ask.body.data.id },
      { $unset: { paymentId: '' } },
    );
    const ex = await ReconException.findOne({ reference: ask.body.data.id });
    const res = await resolve(c.auth, ex?.id, { note: 'x', outcome: 'recorded_elsewhere' });
    expect(res.status).toBe(409);
  });
});

const oid = (/** @type {string} */ id) => new mongoose.Types.ObjectId(id);
