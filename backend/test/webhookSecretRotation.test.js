// Inbound gateway secret rotation (Q4): during an overlap both the new and the previous secret verify; afterwards only the new one.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, pendingPayment } from './helpers/webhooks.js';
import { createApp } from '../src/app.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { loadConfig, webhookSecretFor } from '../src/config.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('webhookSecretFor', () => {
  it('lists the current secret alone when no rotation is under way', () => {
    const config = loadConfig({ NODE_ENV: 'test' });
    expect(webhookSecretFor(config, 'swiftpay')).toEqual(['whsec_dev_swiftpay']);
  });

  it('lists the current secret first and the previous one second during a rotation', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      WEBHOOK_SECRET_SWIFTPAY: 'whsec_new',
      WEBHOOK_SECRET_SWIFTPAY_PREVIOUS: 'whsec_old',
    });
    expect(webhookSecretFor(config, 'swiftpay')).toEqual(['whsec_new', 'whsec_old']);
    expect(webhookSecretFor(config, 'flakypay')).toEqual(['whsec_dev_flakypay']);
  });

  it('knows no secret for an unknown gateway', () => {
    expect(webhookSecretFor(loadConfig({ NODE_ENV: 'test' }), 'nope')).toBeUndefined();
  });
});

describe('receiving a webhook during a rotation', () => {
  /** @param {Record<string, string>} env */
  const rotating = (env) =>
    createApp(loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', ...env }), {
      gatewayClient: fakeGateway(),
    });

  it('accepts a signature made with the previous secret while it is configured, and the new one', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 12300);
    const during = rotating({
      WEBHOOK_SECRET_SWIFTPAY: 'whsec_new',
      WEBHOOK_SECRET_SWIFTPAY_PREVIOUS: 'whsec_dev_swiftpay',
    });
    const body = event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId });
    const withOld = await postWebhook(during, 'swiftpay', body, { secret: 'whsec_dev_swiftpay' });
    expect(withOld.status).toBe(200);
    const withNew = await postWebhook(
      during,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId }),
      {
        secret: 'whsec_new',
      },
    );
    expect(withNew.status).toBe(200);
  });

  it('rejects the retired secret once the overlap is over (previous removed)', async () => {
    const after = rotating({ WEBHOOK_SECRET_SWIFTPAY: 'whsec_new' });
    const res = await postWebhook(
      after,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: 'x' }),
      {
        secret: 'whsec_dev_swiftpay',
      },
    );
    expect(res.status).toBe(401);
  });
});
