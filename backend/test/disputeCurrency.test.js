// A dispute in another currency, or with none, must not hold INR (audit round 1, item 4: same checks on every path).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Dispute } from '../src/models/dispute.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function captured() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 100000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return p;
}
const dispute = (
  /** @type {{ gatewayPaymentId: string }} */ p,
  /** @type {string} */ kind,
  /** @type {Record<string, unknown>} */ over = {},
) =>
  event(`dispute.${kind}`, {
    gatewayPaymentId: p.gatewayPaymentId,
    disputeId: `dp_${p.gatewayPaymentId}`,
    amount: 40000,
    currency: 'INR',
    ...over,
  });
const noteOf = async (/** @type {string} */ id) =>
  (await WebhookEvent.findOne({ eventId: id }))?.note;

describe('dispute currency', () => {
  for (const [label, over] of /** @type {const} */ ([
    ['another currency', { currency: 'USD' }],
    ['no currency', { currency: undefined }],
  ])) {
    it(`dispute.opened with ${label} holds nothing`, async () => {
      const p = await captured();
      const e = dispute(p, 'opened', over);
      await postWebhook(app, 'swiftpay', e);
      expect(await noteOf(e.id)).toBe('anomaly:dispute_currency_mismatch');
      expect((await Payment.findById(p.id))?.disputedAmount).toBe(0);
      expect(await Dispute.countDocuments({ paymentId: p.id })).toBe(0);
    });
  }

  it('dispute.lost in another currency does not give the money away', async () => {
    const p = await captured();
    await postWebhook(app, 'swiftpay', dispute(p, 'opened'));
    const e = dispute(p, 'lost', { currency: 'USD' });
    await postWebhook(app, 'swiftpay', e);
    expect(await noteOf(e.id)).toBe('anomaly:dispute_currency_mismatch');
    expect((await Dispute.findOne({ paymentId: p.id }))?.status).toBe('opened');
  });
});
