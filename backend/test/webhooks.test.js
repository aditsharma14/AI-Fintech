// Webhook receiver: signature, exactly-once, anomalies, refund-before-capture, concurrency, deferred retry.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Order } from '../src/models/order.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { Refund } from '../src/models/refund.js';
import * as ledger from '../src/services/ledgerService.js';
import { computeFees } from '../src/lib/fees.js';
import { retryDueEvents } from '../src/services/webhookService.js';
import { counterSnapshot } from '../src/lib/metrics.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** @param {number} [amount] */
async function setup(amount = 100000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  return { ...m, payment };
}

const balances = async (/** @type {string} */ merchantId) =>
  Object.fromEntries(
    (await ledger.getBalances(merchantId)).accounts.map((a) => [a.account, a.balance]),
  );

describe('signature and timestamp', () => {
  it('a forged signature is 401 and writes nothing', async () => {
    const { payment, merchantId } = await setup();
    const body = capturedEvent(payment);
    const res = await postWebhook(app, 'swiftpay', body, { secret: 'attacker-secret' });
    expect(res.status).toBe(401);
    expect(await WebhookEvent.countDocuments({ eventId: body.id })).toBe(0);
    expect((await Payment.findById(payment.id))?.status).toBe('pending');
    expect(await JournalEntry.countDocuments({ merchantId, reference: payment.id })).toBe(0);
  });

  it('a body tampered after signing is 401', async () => {
    const { payment } = await setup();
    const body = capturedEvent(payment);
    const tampered = JSON.stringify({ ...body, data: { ...body.data, amount: 1 } });
    expect((await postWebhook(app, 'swiftpay', body, { rawOverride: tampered })).status).toBe(401);
  });

  it('a validly signed but 6-minute-old request is rejected, a 4-minute-old one accepted', async () => {
    const { payment } = await setup();
    const old = await postWebhook(app, 'swiftpay', capturedEvent(payment), {
      signedAt: Date.now() - 6 * 60_000,
    });
    expect(old.status).toBe(401);
    const recent = await postWebhook(app, 'swiftpay', capturedEvent(payment), {
      signedAt: Date.now() - 4 * 60_000,
    });
    expect(recent.status).toBe(200);
  });

  it('counts rejected webhooks by gateway and reason (clock skew vs wrong secret), so each can be alerted on', async () => {
    const { payment } = await setup();
    const series = (/** @type {string} */ reason) =>
      counterSnapshot('aegis_webhook_signature_rejected_total', { gateway: 'swiftpay', reason });
    const staleBefore = series('stale');
    const mismatchBefore = series('mismatch');
    await postWebhook(app, 'swiftpay', capturedEvent(payment), {
      signedAt: Date.now() - 6 * 60_000,
    });
    expect(series('stale')).toBe(staleBefore + 1);
    expect(series('mismatch')).toBe(mismatchBefore);
    await postWebhook(app, 'swiftpay', capturedEvent(payment), { secret: 'attacker-secret' });
    expect(series('mismatch')).toBe(mismatchBefore + 1);
    const metrics = await request(app).get('/metrics');
    expect(metrics.text).toContain(
      'aegis_webhook_signature_rejected_total{gateway="swiftpay",reason="stale"}',
    );
  });

  it('unknown gateway is 404, malformed JSON is 400', async () => {
    expect((await postWebhook(app, 'nopay', event('x', { gatewayPaymentId: 'g' }))).status).toBe(
      404,
    );
    const res = await postWebhook(
      app,
      'swiftpay',
      {},
      { rawOverride: 'not json', signOverride: true },
    );
    expect(res.status).toBe(400);
  });
});

describe('capture', () => {
  it('captures, posts the full set of entries, writes outbox and marks the order paid', async () => {
    const { payment, merchantId } = await setup(100000);
    const res = await postWebhook(app, 'swiftpay', capturedEvent(payment));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('processed');

    expect((await Payment.findById(payment.id))?.status).toBe('captured');
    expect((await Order.findById(payment.orderId))?.status).toBe('paid');
    expect((await OutboxEvent.find({ aggregateId: payment.id })).map((e) => e.type)).toEqual([
      'payment.pending',
      'payment.captured',
    ]);

    const { fee, gst } = computeFees(100000);
    expect(fee).toBe(2000);
    expect(gst).toBe(360);
    const b = await balances(merchantId);
    expect(b.customer_clearing).toBe(0);
    expect(b.merchant_balance).toBe(100000);
    expect(b.gateway_receivable).toBe(100000 - fee - gst);
    expect(b.fees_expense).toBe(fee);
    expect(b.gst_on_fees).toBe(gst);
    // What we owe the merchant net of fees equals what the gateway owes us.
    expect(b.merchant_balance - b.fees_expense - b.gst_on_fees).toBe(b.gateway_receivable);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('the same event delivered 5 times has exactly one effect', async () => {
    const { payment, merchantId } = await setup();
    const body = capturedEvent(payment);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await postWebhook(app, 'swiftpay', body));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.map((r) => r.body.data.duplicate)).toEqual([false, true, true, true, true]);
    expect(await WebhookEvent.countDocuments({ eventId: body.id })).toBe(1);
    expect(await JournalEntry.countDocuments({ merchantId, reference: payment.id })).toBe(2);
    expect(
      await OutboxEvent.countDocuments({ aggregateId: payment.id, type: 'payment.captured' }),
    ).toBe(1);
  });

  it('5 simultaneous copies of the same event still have one effect', async () => {
    const { payment, merchantId } = await setup();
    const body = capturedEvent(payment);
    await Promise.all(Array.from({ length: 5 }, () => postWebhook(app, 'swiftpay', body)));
    expect(await JournalEntry.countDocuments({ merchantId, reference: payment.id })).toBe(2);
    expect(
      (await Payment.findById(payment.id))?.history.filter((h) => h.to === 'captured'),
    ).toHaveLength(1);
  });

  it('100 concurrent capture webhooks (distinct event ids) -> exactly one capture, ledger balanced', async () => {
    const { payment, merchantId } = await setup();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => postWebhook(app, 'swiftpay', capturedEvent(payment))),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.data.status === 'processed')).toHaveLength(1);
    const p = await Payment.findById(payment.id);
    expect(p?.status).toBe('captured');
    expect(p?.history.filter((h) => h.to === 'captured')).toHaveLength(1);
    expect(await JournalEntry.countDocuments({ merchantId, reference: payment.id })).toBe(2);
    expect(
      await OutboxEvent.countDocuments({ aggregateId: payment.id, type: 'payment.captured' }),
    ).toBe(1);
    expect((await balances(merchantId)).merchant_balance).toBe(100000);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  }, 120000);

  it('a capture with the wrong amount is an anomaly and is never applied', async () => {
    const { payment } = await setup(5000);
    const res = await postWebhook(app, 'swiftpay', capturedEvent({ ...payment, amount: 4999 }));
    expect(res.body.data.status).toBe('ignored');
    expect((await WebhookEvent.findOne({ gatewayPaymentId: payment.gatewayPaymentId }))?.note).toBe(
      'anomaly:amount_mismatch',
    );
    expect((await Payment.findById(payment.id))?.status).toBe('pending');
  });

  it('payment.failed fails the payment without ledger entries; a late capture is booked and refunded, never ignored (D69)', async () => {
    const { payment, merchantId } = await setup();
    await postWebhook(
      app,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: payment.gatewayPaymentId }),
    );
    expect((await Payment.findById(payment.id))?.status).toBe('failed');
    expect(await JournalEntry.countDocuments({ merchantId })).toBe(0);
    const lateEvent = capturedEvent(payment);
    const late = await postWebhook(app, 'swiftpay', lateEvent);
    expect(late.body.data.status).toBe('processed');
    expect((await WebhookEvent.findOne({ eventId: lateEvent.id }))?.note).toBe(
      'anomaly:late_capture_auto_refund',
    );
    expect(await JournalEntry.countDocuments({ merchantId })).toBeGreaterThan(0);
    expect((await Payment.findById(payment.id))?.status).toBe('failed');
  });
});

describe('refund.processed', () => {
  /** Creates the state a real refund request would leave: a pending Refund and its reservation entry. */
  async function requestRefund(
    /** @type {string} */ merchantId,
    /** @type {{id: string}} */ payment,
    /** @type {number} */ amount,
  ) {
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
  const refundEvent = (
    /** @type {{gatewayPaymentId: string}} */ p,
    /** @type {string} */ refundId,
    /** @type {number} */ amount,
  ) =>
    event('refund.processed', {
      currency: 'INR',
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: `gwr_${refundId}`,
      reference: refundId,
      amount,
    });

  it('refund event arriving BEFORE its capture is stored, then applied once the capture lands', async () => {
    const { payment, merchantId } = await setup(100000);
    const refund = await requestRefund(merchantId, payment, 30000);

    const early = await postWebhook(
      app,
      'swiftpay',
      refundEvent(payment, String(refund._id), 30000),
    );
    expect(early.body.data.status).toBe('deferred');
    const stored = await WebhookEvent.findOne({
      type: 'refund.processed',
      gatewayPaymentId: payment.gatewayPaymentId,
    });
    expect(stored?.status).toBe('deferred'); // stored, not lost
    expect((await Payment.findById(payment.id))?.status).toBe('pending');

    await postWebhook(app, 'swiftpay', capturedEvent(payment));

    const p = await Payment.findById(payment.id);
    expect(p?.status).toBe('partially_refunded');
    expect(p?.refundedAmount).toBe(30000);
    expect(p?.refundPending).toBe(0);
    expect((await WebhookEvent.findById(stored?._id))?.status).toBe('processed');
    expect((await Refund.findById(refund._id))?.status).toBe('processed');
    const b = await balances(merchantId);
    expect(b.refunds_payable).toBe(0);
    expect(b.merchant_balance).toBe(70000);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('a full refund moves the payment to refunded; a duplicate refund event changes nothing', async () => {
    const { payment, merchantId } = await setup(50000);
    await postWebhook(app, 'swiftpay', capturedEvent(payment));
    const refund = await requestRefund(merchantId, payment, 50000);
    const ev = refundEvent(payment, String(refund._id), 50000);
    await postWebhook(app, 'swiftpay', ev);
    await postWebhook(app, 'swiftpay', ev);
    await postWebhook(app, 'swiftpay', { ...ev, id: 'evt_other' }); // same refund, new event id
    expect((await Payment.findById(payment.id))?.status).toBe('refunded');
    expect((await Payment.findById(payment.id))?.refundedAmount).toBe(50000);
    expect((await balances(merchantId)).refunds_payable).toBe(0);
  });
});

describe('deferred events', () => {
  it('an event for a payment we do not know yet is deferred, then applied by the retry worker', async () => {
    const m = await registerMerchant(app);
    const early = event('payment.captured', {
      gatewayPaymentId: 'gw_early_1',
      reference: 'x',
      amount: 2500,
      currency: 'INR',
    });
    const res = await postWebhook(app, 'swiftpay', early);
    expect(res.body.data.status).toBe('deferred');

    // Our own "payment created" write lands afterwards.
    const payment = await pendingPayment(app, m.token, 2500);
    await Payment.updateOne({ _id: payment.id }, { $set: { gatewayPaymentId: 'gw_early_1' } });
    await WebhookEvent.updateOne(
      { eventId: early.id },
      { $set: { nextRetryAt: new Date(Date.now() - 1000) } },
    );

    expect(await retryDueEvents()).toBeGreaterThanOrEqual(1);
    expect((await Payment.findById(payment.id))?.status).toBe('captured');
  });

  it('gives up (dead) after too many attempts instead of retrying forever', async () => {
    const early = event('payment.captured', { gatewayPaymentId: 'gw_never', amount: 1 });
    await postWebhook(app, 'swiftpay', early);
    await WebhookEvent.updateOne(
      { eventId: early.id },
      { $set: { attempts: 9, nextRetryAt: new Date(Date.now() - 1000) } },
    );
    await retryDueEvents();
    expect((await WebhookEvent.findOne({ eventId: early.id }))?.status).toBe('dead');
  });
});
