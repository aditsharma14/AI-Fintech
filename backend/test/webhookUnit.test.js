// Webhook service outcomes the broader suite does not pin down: stored status and note per case, retry backoff, exhaustion.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import * as ledger from '../src/services/ledgerService.js';
import { processEvent } from '../src/services/webhookService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function setup(amount = 50000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  return { ...m, payment };
}
const captured = async (amount = 50000) => {
  const s = await setup(amount);
  await postWebhook(app, 'swiftpay', capturedEvent(s.payment));
  return s;
};
/** The stored outcome of the event with this id. @param {string} eventId */
const outcome = async (eventId) => {
  const e = await WebhookEvent.findOne({ eventId }).lean();
  return { status: e?.status, note: e?.note, attempts: e?.attempts, nextRetryAt: e?.nextRetryAt };
};
/** @param {{ gatewayPaymentId: string }} p @param {string} refundId @param {number} amount @param {string} [id] */
const refundEvent = (p, refundId, amount, id = `evt_${Math.random().toString(36).slice(2)}`) =>
  event(
    'refund.processed',
    {
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: `gwr_${refundId}`,
      reference: refundId,
      amount,
      currency: 'INR',
    },
    id,
  );
/** A pending refund with its reservation posting, as a real request leaves it. @param {string} merchantId @param {{ id: string }} payment @param {number} amount */
async function pendingRefund(merchantId, payment, amount) {
  const refund = await Refund.create({ merchantId, paymentId: payment.id, amount });
  await Payment.updateOne({ _id: payment.id }, { $inc: { refundPending: amount } });
  await ledger.post(
    merchantId,
    [
      { account: 'merchant_balance', side: 'debit', amount },
      { account: 'refunds_payable', side: 'credit', amount },
    ],
    { reference: payment.id, idempotencyKey: `refund-reserve:${refund._id}` },
  );
  return refund;
}

describe('event outcomes', () => {
  it('an event type the service does not know is stored as ignored/unknown_type', async () => {
    const { payment } = await setup();
    const e = event('payment.teleported', { gatewayPaymentId: payment.gatewayPaymentId });
    await postWebhook(app, 'swiftpay', e);
    expect(await outcome(e.id)).toMatchObject({ status: 'ignored', note: 'unknown_type' });
  });

  it('payment.failed fails a pending payment, and is a no-op (already_applied) on one that is no longer pending', async () => {
    const { payment } = await setup();
    const failed = event('payment.failed', { gatewayPaymentId: payment.gatewayPaymentId });
    await postWebhook(app, 'swiftpay', failed);
    expect(await outcome(failed.id)).toMatchObject({ status: 'processed' });
    expect((await Payment.findById(payment.id))?.status).toBe('failed');

    const done = await captured();
    const late = event('payment.failed', { gatewayPaymentId: done.payment.gatewayPaymentId });
    await postWebhook(app, 'swiftpay', late);
    expect(await outcome(late.id)).toMatchObject({ status: 'ignored', note: 'already_applied' });
    expect((await Payment.findById(done.payment.id))?.status).toBe('captured');
  });

  it('a payment still in `created` defers every event but refunds with the matching reason', async () => {
    const { payment } = await setup();
    await Payment.updateOne({ _id: payment.id }, { $set: { status: 'created' } });
    const cap = capturedEvent(payment);
    await postWebhook(app, 'swiftpay', cap);
    expect(await outcome(cap.id)).toMatchObject({
      status: 'deferred',
      note: 'payment_created_not_confirmed',
    });
    const ref = refundEvent(payment, String(new mongoose.Types.ObjectId()), 100);
    await postWebhook(app, 'swiftpay', ref);
    expect(await outcome(ref.id)).toMatchObject({
      status: 'deferred',
      note: 'refund_before_capture',
    });
  });

  it('a webhook for a payment we do not have is deferred as payment_not_found_yet', async () => {
    const e = event('payment.captured', { gatewayPaymentId: `gw_${Math.random()}`, amount: 100 });
    await postWebhook(app, 'swiftpay', e);
    expect(await outcome(e.id)).toMatchObject({
      status: 'deferred',
      note: 'payment_not_found_yet',
    });
  });
});

describe('refund.processed', () => {
  it('an unknown refund, or one that belongs to another payment, is an anomaly and changes nothing', async () => {
    const a = await captured();
    const unknown = refundEvent(a.payment, String(new mongoose.Types.ObjectId()), 100);
    await postWebhook(app, 'swiftpay', unknown);
    expect(await outcome(unknown.id)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:unknown_refund',
    });

    const b = await captured();
    const theirs = await pendingRefund(b.merchantId, b.payment, 1000);
    const crossed = refundEvent(a.payment, String(theirs._id), 1000);
    await postWebhook(app, 'swiftpay', crossed);
    expect(await outcome(crossed.id)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:unknown_refund',
    });
    expect((await Refund.findById(theirs._id))?.status).toBe('pending');
  });

  it('applies once (processed, no note); the same refund confirmed again under a new event id is already_applied', async () => {
    const s = await captured();
    const r = await pendingRefund(s.merchantId, s.payment, 2000);
    const first = refundEvent(s.payment, String(r._id), 2000);
    await postWebhook(app, 'swiftpay', first);
    const stored = await outcome(first.id);
    expect(stored.status).toBe('processed');
    expect(stored.note).toBeUndefined();
    const again = refundEvent(s.payment, String(r._id), 2000);
    await postWebhook(app, 'swiftpay', again);
    expect(await outcome(again.id)).toMatchObject({ status: 'ignored', note: 'already_applied' });
    expect((await Payment.findById(s.payment.id))?.refundedAmount).toBe(2000);
  });
});

describe('deferred retry', () => {
  /** A deferred event for a payment that never appears, put back in the state it would be after `attempts - 1` tries. */
  async function deferred(/** @type {number} */ attempts) {
    const e = event('payment.captured', { gatewayPaymentId: `gw_${Math.random()}`, amount: 100 });
    await postWebhook(app, 'swiftpay', e);
    const stored = await WebhookEvent.findOne({ eventId: e.id });
    await WebhookEvent.updateOne(
      { _id: stored?._id },
      { $set: { status: 'deferred', attempts: attempts - 1 } },
    );
    return { id: e.id, dbId: String(stored?._id) };
  }
  const delayOf = async (/** @type {string} */ id) => {
    const o = await outcome(id);
    return /** @type {Date} */ (o.nextRetryAt).getTime() - Date.now();
  };

  it('backs off 5 s, 10 s, 20 s ... doubling per attempt', async () => {
    const first = await postWebhook(
      app,
      'swiftpay',
      event('payment.captured', { gatewayPaymentId: `gw_${Math.random()}`, amount: 1 }),
    );
    expect(first.body.data.status).toBe('deferred');
    for (const [attempt, seconds] of [
      [1, 5],
      [2, 10],
      [4, 40],
    ]) {
      const d = await deferred(attempt);
      await processEvent(d.dbId);
      const ms = await delayOf(d.id);
      expect(ms, `attempt ${attempt}`).toBeGreaterThan(seconds * 1000 - 3000);
      expect(ms, `attempt ${attempt}`).toBeLessThanOrEqual(seconds * 1000);
    }
  });

  it('the ninth attempt waits 5 s * 2^8 (about 21 minutes) and the tenth failed attempt is dead rather than deferred', async () => {
    const d = await deferred(9);
    await processEvent(d.dbId);
    expect((await outcome(d.id)).status).toBe('deferred');
    const ms = await delayOf(d.id);
    expect(ms).toBeGreaterThan(1_280_000 - 3_000);
    expect(ms).toBeLessThanOrEqual(1_280_000);
    const last = await deferred(10);
    await processEvent(last.dbId);
    expect((await outcome(last.id)).status).toBe('dead');
  });

  it('processing an event does not reprocess it as its own waiting sibling', async () => {
    const s = await setup();
    const cap = capturedEvent(s.payment);
    await postWebhook(app, 'swiftpay', cap);
    expect((await outcome(cap.id)).attempts).toBe(1);
  });

  it('a processed capture releases the refund events that were waiting for it, and only those for this payment', async () => {
    const s = await setup(60000);
    const other = await setup(60000);
    const r = await pendingRefund(s.merchantId, s.payment, 1000);
    const waiting = refundEvent(s.payment, String(r._id), 1000);
    await postWebhook(app, 'swiftpay', waiting);
    expect((await outcome(waiting.id)).status).toBe('deferred');
    const bystander = refundEvent(other.payment, String(new mongoose.Types.ObjectId()), 10);
    await postWebhook(app, 'swiftpay', bystander);
    await postWebhook(app, 'swiftpay', capturedEvent(s.payment));
    expect((await outcome(waiting.id)).status).toBe('processed');
    expect((await outcome(bystander.id)).status).toBe('deferred');
  });
});
