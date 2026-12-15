// Webhook service: refusal wording and logging, which errors are swallowed, the status of an event nobody claims,
// and that retry bookkeeping applies only to deferred events.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { logger } from '../src/lib/logger.js';
import { Payment } from '../src/models/payment.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import * as eventRepo from '../src/repositories/webhookEventRepo.js';
import { processEvent, receive } from '../src/services/webhookService.js';
import { loadConfig } from '../src/config.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

async function setup(amount = 50000) {
  const m = await registerMerchant(app);
  return { ...m, payment: await pendingPayment(app, m.token, amount) };
}
const stored = (/** @type {string} */ eventId) => WebhookEvent.findOne({ eventId }).lean();

describe('refusals', () => {
  it('a bad signature is 401 with its message, is logged with gateway and reason, and logs no signature', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const res = await postWebhook(app, 'swiftpay', event('payment.captured', {}), {
      secret: 'wrong',
    });
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid webhook signature');
    expect(warn).toHaveBeenCalledWith(
      { gateway: 'swiftpay', reason: 'mismatch' },
      'webhook rejected',
    );
  });

  it('a signed body that is not a webhook is 400 INVALID_WEBHOOK with its message', async () => {
    const res = await postWebhook(
      app,
      'swiftpay',
      {},
      { rawOverride: '{"nope":1}', signOverride: true },
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_WEBHOOK',
      message: 'Malformed webhook payload',
    });
  });

  it('a database error on insert is not mistaken for a duplicate', async () => {
    vi.spyOn(eventRepo, 'insert').mockRejectedValue(new Error('disk on fire'));
    const config = loadConfig();
    const e = event('payment.captured', { gatewayPaymentId: 'gw_x' });
    const raw = JSON.stringify(e);
    const { signHeader } = await import('../src/lib/webhookSignature.js');
    await expect(
      receive(config, 'swiftpay', raw, signHeader('whsec_dev_swiftpay', raw)),
    ).rejects.toThrow('disk on fire');
  });
});

describe('processing bookkeeping', () => {
  it('an event nobody can claim (already finished) reports noop and changes nothing', async () => {
    const { payment } = await setup();
    const e = capturedEvent(payment);
    await postWebhook(app, 'swiftpay', e);
    const before = await stored(e.id);
    expect(before?.status).toBe('processed');
    expect(await processEvent(String(before?._id))).toBe('noop');
    expect((await stored(e.id))?.attempts).toBe(before?.attempts);
  });

  it('an event on its last attempt that succeeds is processed, not dead, and sets no retry time', async () => {
    const { payment } = await setup();
    const e = capturedEvent(payment);
    await postWebhook(app, 'swiftpay', e, { signedAt: 1 }).catch(() => {});
    const row = await WebhookEvent.create({
      gateway: 'swiftpay',
      eventId: `last_${e.id}`,
      type: 'payment.captured',
      rawBody: JSON.stringify(e),
      gatewayPaymentId: payment.gatewayPaymentId,
      status: 'received',
      attempts: 9,
    });
    expect(await processEvent(String(row._id))).toBe('processed');
    const after = await WebhookEvent.findById(row._id).lean();
    expect(after?.attempts).toBe(10);
    expect(after?.nextRetryAt ?? null).toBeNull();
  });

  it('a capture for a payment that is already captured is ignored as already_applied', async () => {
    const { payment } = await setup();
    await postWebhook(app, 'swiftpay', capturedEvent(payment));
    const again = capturedEvent(payment);
    await postWebhook(app, 'swiftpay', again);
    expect(await stored(again.id)).toMatchObject({ status: 'ignored', note: 'already_applied' });
  });

  it('payment.failed records the reason gateway_failed in the payment history', async () => {
    const { payment } = await setup();
    await postWebhook(
      app,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: payment.gatewayPaymentId }),
    );
    const p = await Payment.findById(payment.id).lean();
    expect(p?.history?.at(-1)).toMatchObject({
      from: 'pending',
      to: 'failed',
      reason: 'gateway_failed',
    });
  });
});
