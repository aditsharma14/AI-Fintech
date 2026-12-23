// Pins webhookService's exact refusals, metrics and logs, the Razorpay edge cases, and the two duplicate-capture paths (expired and failed payments whose order was paid by another payment).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { loadConfig } from '../src/config.js';
import { logger } from '../src/lib/logger.js';
import { counterSnapshot } from '../src/lib/metrics.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import * as eventRepo from '../src/repositories/webhookEventRepo.js';
import { receive, receiveRazorpay, processEvent } from '../src/services/webhookService.js';
import { transition } from '../src/services/paymentStateMachine.js';

const SECRET = 'rzp_whsec_test_0123456789';
const rzpConfig = loadConfig({
  NODE_ENV: 'test',
  BCRYPT_COST: '4',
  RAZORPAY_ENABLED: 'true',
  RAZORPAY_KEY_ID: 'rzp_test_abc123',
  RAZORPAY_KEY_SECRET: 'key_secret_value_1234',
  WEBHOOK_SECRET_RAZORPAY: SECRET,
});
const plainConfig = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4' });
const sign = (/** @type {string} */ raw) => createHmac('sha256', SECRET).update(raw).digest('hex');

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

describe('refusals name what was wrong', () => {
  it('an unknown gateway is 404 "Unknown gateway"', async () => {
    await expect(receive(plainConfig, 'nopay', '{}', 'sig')).rejects.toMatchObject({
      status: 404,
      message: 'Unknown gateway',
    });
  });

  it('Razorpay while disabled is 404 "Unknown gateway"', async () => {
    await expect(receiveRazorpay(plainConfig, '{}', 'sig', 'evt')).rejects.toMatchObject({
      status: 404,
      message: 'Unknown gateway',
    });
  });

  it('a bad Razorpay signature is 401, counted by gateway and reason, and logged without the signature', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const before = counterSnapshot('aegis_webhook_signature_rejected_total', {
      gateway: 'razorpay',
      reason: 'mismatch',
    });
    await expect(
      receiveRazorpay(rzpConfig, '{"a":1}', 'f'.repeat(64), 'evt'),
    ).rejects.toMatchObject({
      status: 401,
      message: 'Invalid webhook signature',
    });
    expect(
      counterSnapshot('aegis_webhook_signature_rejected_total', {
        gateway: 'razorpay',
        reason: 'mismatch',
      }),
    ).toBe(before + 1);
    expect(warn).toHaveBeenCalledWith(
      { gateway: 'razorpay', reason: 'mismatch' },
      'webhook rejected',
    );
  });

  it('a signed Razorpay call with no event id header is 400 INVALID_WEBHOOK', async () => {
    const raw = '{}';
    await expect(receiveRazorpay(rzpConfig, raw, sign(raw), undefined)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_WEBHOOK',
      message: 'Missing X-Razorpay-Event-Id',
    });
  });

  it('signed but unparseable JSON is 400 "Malformed webhook payload"', async () => {
    const raw = '{not json';
    await expect(receiveRazorpay(rzpConfig, raw, sign(raw), 'evt_x')).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_WEBHOOK',
      message: 'Malformed webhook payload',
    });
  });

  it('a mapped event that fails our envelope (event id over 200 characters) is 400 too', async () => {
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 100, currency: 'INR' } },
      },
    });
    await expect(receiveRazorpay(rzpConfig, raw, sign(raw), 'e'.repeat(201))).rejects.toMatchObject(
      { status: 400, code: 'INVALID_WEBHOOK', message: 'Malformed webhook payload' },
    );
  });

  it('an event type we do not act on is acknowledged as ignored, not a duplicate, and not stored', async () => {
    const raw = JSON.stringify({
      event: 'order.paid',
      payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1' } } },
    });
    const before = await WebhookEvent.countDocuments({ gateway: 'razorpay' });
    expect(await receiveRazorpay(rzpConfig, raw, sign(raw), 'evt_ignored')).toEqual({
      duplicate: false,
      status: 'ignored',
    });
    expect(await WebhookEvent.countDocuments({ gateway: 'razorpay' })).toBe(before);
  });
});

describe('ingest and processEvent', () => {
  it('fails loudly if a duplicate event cannot be read back', async () => {
    vi.spyOn(eventRepo, 'insert').mockRejectedValue(
      Object.assign(new Error('dup'), { code: 11000 }),
    );
    vi.spyOn(eventRepo, 'findByEventId').mockResolvedValue(null);
    const raw = JSON.stringify(event('payment.captured', { gatewayPaymentId: 'gw_x' }));
    // swiftpay's secret comes from the test config
    const res = await postWebhook(app, 'swiftpay', JSON.parse(raw));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('webhook event vanished'); // the message stays internal
  });

  it('processing an event that is already finished does nothing and says noop', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 3000);
    const body = capturedEvent(p);
    await postWebhook(app, 'swiftpay', body);
    const stored = await WebhookEvent.findOne({ eventId: body.id });
    expect(await processEvent(String(stored?._id))).toBe('noop');
  });

  it('opens one transaction named webhook_event per processed event and ends its session', async () => {
    const attempts = () => counterSnapshot('aegis_txn_attempts_total', { name: 'webhook_event' });
    const before = attempts();
    const end = vi.spyOn(mongoose.mongo.ClientSession.prototype, 'endSession');
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 3100);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    expect(attempts()).toBeGreaterThan(before);
    expect(end).toHaveBeenCalled();
  });
});

describe('a capture that arrives for a payment the order no longer needs', () => {
  const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
  let n = 0;

  /** Payment A (about to become `terminal`) and payment B on the same order, B captured so the order is paid. */
  async function paidByAnother(/** @type {'expired' | 'failed'} */ terminal) {
    const m = await registerMerchant(app);
    const a = await pendingPayment(app, m.token, 7700);
    if (terminal === 'expired') await transition(m.merchantId, a.id, 'expired', { reason: 'test' });
    else
      await postWebhook(
        app,
        'swiftpay',
        event('payment.failed', { gatewayPaymentId: a.gatewayPaymentId }),
      );
    const b = await request(app)
      .post(`/api/v1/orders/${a.orderId}/payments`)
      .set({ ...auth(m.token), 'Idempotency-Key': `dup-${++n}-${terminal}` })
      .send({ gateway: 'swiftpay' });
    expect(b.status).toBe(201);
    await postWebhook(app, 'swiftpay', capturedEvent(b.body.data));
    return { m, a };
  }

  it.each([
    ['expired', 'auto: duplicate capture on paid order'],
    ['failed', 'auto: duplicate capture on paid order'],
  ])(
    'a %s payment captured after another paid the order is refunded in full, once',
    async (terminal, reason) => {
      const { a } = await paidByAnother(/** @type {'expired' | 'failed'} */ (terminal));
      const late = capturedEvent(a);
      const res = await postWebhook(app, 'swiftpay', late);
      expect(res.body.data.status).toBe('processed');
      expect((await WebhookEvent.findOne({ eventId: late.id }))?.note).toBe(
        'anomaly:duplicate_capture_auto_refund',
      );
      const refunds = await Refund.find({ paymentId: a.id });
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({ amount: 7700, orphan: true, reason });
      expect((await Payment.findById(a.id))?.status).toBe(terminal); // terminal status never rewritten
    },
  );

  it('an expired payment captured when the order is NOT paid says "capture after expiry"', async () => {
    const m = await registerMerchant(app);
    const a = await pendingPayment(app, m.token, 4100);
    await transition(m.merchantId, a.id, 'expired', { reason: 'test' });
    await postWebhook(app, 'swiftpay', capturedEvent(a));
    expect((await Refund.findOne({ paymentId: a.id }))?.reason).toBe('auto: capture after expiry');
  });
});
