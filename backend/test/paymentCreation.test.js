// Payment creation under ambiguous gateway outcomes: definite rejection, timeout after/before the gateway acted, sweeper.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent } from './helpers/webhooks.js';
import { createApp } from '../src/app.js';
import { Payment } from '../src/models/payment.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { Refund } from '../src/models/refund.js';
import { transition } from '../src/services/paymentStateMachine.js';
import * as ledger from '../src/services/ledgerService.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';
import { resolveCreatedPayments } from '../src/workers/paymentSweeper.js';

/** @type {import('express').Express} */
let app;
/** @type {import('../src/config.js').Config} */
let config;
beforeAll(async () => {
  ({ app, config } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** Creates an order and tries to pay it through an app wired to the given fake gateway. */
async function attempt(/** @type {ReturnType<typeof fakeGateway>} */ gw) {
  const m = await registerMerchant(app);
  const order = await request(app)
    .post('/api/v1/orders')
    .set(auth(m.token))
    .send({ amount: 25000 });
  const res = await request(createApp(config, { gatewayClient: gw }))
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(m.token))
    .send({ gateway: 'swiftpay' });
  const payment = await Payment.findOne({ orderId: order.body.data.id });
  return { ...m, res, payment, orderId: String(order.body.data.id) };
}

describe('payment creation outcomes', () => {
  it('a definite gateway rejection marks the payment failed immediately', async () => {
    const { res, payment } = await attempt(fakeGateway({ fail: true }));
    expect(res.status).toBe(502);
    expect(payment?.status).toBe('failed');
  });

  it('a timeout after the gateway created it: payment stays created, sweeper finds it and moves it to pending', async () => {
    const gw = fakeGateway();
    gw.setCreateMode('timeout_after_creating');
    const { res, payment } = await attempt(gw);
    expect(res.status).toBe(502);
    expect(payment?.status).toBe('created');
    expect(gw.payments.size).toBe(1);
    const summary = await resolveCreatedPayments({ gatewayClient: gw, olderThanMs: 0 });
    expect(summary.pending).toBeGreaterThanOrEqual(1);
    const after = await Payment.findById(payment?._id);
    expect(after?.status).toBe('pending');
    expect(after?.gatewayPaymentId).toBe(gw.payments.get(String(payment?._id))?.gatewayPaymentId);
    expect(after?.checkoutUrl).toBeTruthy();
  });

  it('a timeout before the gateway acted: sweeper fails the payment; a second sweep changes nothing', async () => {
    const gw = fakeGateway();
    gw.setCreateMode('timeout_before_creating');
    const { payment } = await attempt(gw);
    expect(gw.payments.size).toBe(0);
    await resolveCreatedPayments({ gatewayClient: gw, olderThanMs: 0 });
    expect((await Payment.findById(payment?._id))?.status).toBe('failed');
    expect((await resolveCreatedPayments({ gatewayClient: gw, olderThanMs: 0 })).checked).toBe(0);
  });

  it('young created payments are left alone (the original request may still be in flight)', async () => {
    const gw = fakeGateway();
    gw.setCreateMode('timeout_after_creating');
    const { payment } = await attempt(gw);
    await resolveCreatedPayments({ gatewayClient: gw, olderThanMs: 60_000 });
    expect((await Payment.findById(payment?._id))?.status).toBe('created');
  });

  it('a webhook for a payment still in `created` is deferred, not ignored', async () => {
    const gw = fakeGateway();
    gw.setCreateMode('timeout_after_creating');
    const { payment } = await attempt(gw);
    const gatewayPaymentId = String(gw.payments.get(String(payment?._id))?.gatewayPaymentId);
    // Simulate the webhook arriving after our row learned the gateway id but before it left `created`.
    await Payment.updateOne({ _id: payment?._id }, { $set: { gatewayPaymentId } });
    const ev = event('payment.captured', {
      gatewayPaymentId,
      reference: String(payment?._id),
      amount: 25000,
      currency: 'INR',
    });
    const res = await postWebhook(app, 'swiftpay', ev);
    expect(res.body.data.status).toBe('deferred');
    expect((await WebhookEvent.findOne({ eventId: ev.id }))?.note).toBe(
      'payment_created_not_confirmed',
    );
    expect((await Payment.findById(payment?._id))?.status).toBe('created');
  });
});

describe('one active payment per order (P0-4)', () => {
  it('20 parallel createPayment calls for one order produce exactly one payment', async () => {
    const m = await registerMerchant(app);
    const order = await request(app)
      .post('/api/v1/orders')
      .set(auth(m.token))
      .send({ amount: 9900 });
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post(`/api/v1/orders/${order.body.data.id}/payments`)
          .set(auth(m.token))
          .send({ gateway: 'swiftpay' }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
    expect(await Payment.countDocuments({ orderId: order.body.data.id })).toBe(1);
  });

  it('a new attempt is allowed once the previous one failed', async () => {
    const m = await registerMerchant(app);
    const order = await request(app)
      .post('/api/v1/orders')
      .set(auth(m.token))
      .send({ amount: 9900 });
    const pay = () =>
      request(app)
        .post(`/api/v1/orders/${order.body.data.id}/payments`)
        .set(auth(m.token))
        .send({ gateway: 'swiftpay' });
    const first = await pay();
    expect(first.status).toBe(201);
    expect((await pay()).status).toBe(409);
    await transition(m.merchantId, first.body.data.id, 'failed', { reason: 'test' });
    expect((await pay()).status).toBe(201);
  });
});

describe('late capture on an order another payment already paid (P0-4)', () => {
  it('books the capture, auto-reserves a full refund, and the resolver sends it to the gateway', async () => {
    const m = await registerMerchant(app);
    const order = await request(app)
      .post('/api/v1/orders')
      .set(auth(m.token))
      .send({ amount: 30000 });
    const pay = () =>
      request(app)
        .post(`/api/v1/orders/${order.body.data.id}/payments`)
        .set(auth(m.token))
        .send({ gateway: 'swiftpay' });
    const a = (await pay()).body.data;
    await transition(m.merchantId, a.id, 'expired', { reason: 'test_expired' });
    const b = (await pay()).body.data;
    expect((await postWebhook(app, 'swiftpay', capturedEvent(b))).body.data.status).toBe(
      'processed',
    );
    expect((await Payment.findById(a.id))?.status).toBe('expired');

    const late = capturedEvent(a);
    const res = await postWebhook(app, 'swiftpay', late);
    expect(res.body.data.status).toBe('processed');
    expect((await WebhookEvent.findOne({ eventId: late.id }))?.note).toBe(
      'anomaly:duplicate_capture_auto_refund',
    );
    const refunds = await Refund.find({ paymentId: a.id });
    expect(refunds).toHaveLength(1);
    expect([refunds[0].amount, refunds[0].status]).toEqual([30000, 'pending']);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);

    const gw = fakeGateway();
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 }); // sends it
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 }); // sees it processed and books it
    expect(gw.refunds.has(String(refunds[0]._id))).toBe(true);
    const done = await Payment.findById(a.id);
    expect(done?.status).toBe('expired'); // terminal status is never rewritten
    expect((await Refund.findOne({ paymentId: a.id }))?.status).toBe('processed');
    const bal = Object.fromEntries(
      (await ledger.getBalances(m.merchantId)).accounts.map((x) => [x.account, x.balance]),
    );
    expect(bal.refunds_payable).toBe(0);
    expect((await Payment.findById(b.id))?.status).toBe('captured'); // the legitimate payment is untouched
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
    // Redelivering the same webhook does nothing more.
    await postWebhook(app, 'swiftpay', late);
    expect(await Refund.countDocuments({ paymentId: a.id })).toBe(1);
  });
});
