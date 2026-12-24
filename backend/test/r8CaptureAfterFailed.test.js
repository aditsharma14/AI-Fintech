// A capture the gateway reports after it reported the payment failed is booked and refunded like a capture after expiry (audit round 4, item 1; D69).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const failed = (/** @type {{ gatewayPaymentId: string }} */ p) =>
  event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId });
const noteOf = async (/** @type {string} */ id) =>
  (await WebhookEvent.findOne({ eventId: id }))?.note;

/** A payment the gateway failed, on an order nobody has paid. */
async function failedPayment() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', failed(p));
  expect((await Payment.findById(p.id))?.status).toBe('failed');
  return { m, auth, p };
}
const retry = (/** @type {{ auth: Record<string, string>, p: { orderId: string } }} */ c) =>
  request(app)
    .post(`/api/v1/orders/${c.p.orderId}/payments`)
    .set(c.auth)
    .send({ gateway: 'swiftpay' });

describe('payment.failed, then a correct payment.captured', () => {
  it('with the order unpaid: booked, and the automatic full refund is reserved, in one step', async () => {
    const c = await failedPayment();
    const ev = capturedEvent(c.p);
    expect((await postWebhook(app, 'swiftpay', ev)).status).toBe(200);
    expect(await noteOf(ev.id)).toBe('anomaly:late_capture_auto_refund');
    const refunds = await Refund.find({ paymentId: c.p.id }).lean();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ orphan: true, amount: 50000 });
    expect(await JournalEntry.countDocuments({ reference: c.p.id })).toBeGreaterThan(0);
    expect((await Payment.findById(c.p.id))?.status).toBe('failed');
  });

  it('a repeat of the same capture refunds once', async () => {
    const c = await failedPayment();
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(1);
  });

  it('late capture BEFORE a second payment succeeds: the first customer is refunded, the second payment still works', async () => {
    const c = await failedPayment();
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    const second = await retry(c);
    expect(second.status).toBe(201);
    await postWebhook(app, 'swiftpay', capturedEvent(second.body.data));
    expect((await Payment.findById(second.body.data.id))?.status).toBe('captured');
    expect(await Refund.countDocuments({ paymentId: c.p.id, orphan: true })).toBe(1);
    expect(await Refund.countDocuments({ paymentId: second.body.data.id })).toBe(0);
  });

  it('late capture AFTER a second payment succeeded: a duplicate charge, refunded', async () => {
    const c = await failedPayment();
    const second = await retry(c);
    await postWebhook(app, 'swiftpay', capturedEvent(second.body.data));
    const ev = capturedEvent(c.p);
    await postWebhook(app, 'swiftpay', ev);
    expect(await noteOf(ev.id)).toBe('anomaly:duplicate_capture_auto_refund');
    expect(await Refund.countDocuments({ paymentId: c.p.id, orphan: true })).toBe(1);
    expect((await Payment.findById(second.body.data.id))?.status).toBe('captured');
  });
});
