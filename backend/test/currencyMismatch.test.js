// A capture webhook in a different currency than the payment must never be booked as INR.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { JournalEntry } from '../src/models/journalEntry.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('capture currency check', () => {
  it('ignores a USD capture of an INR payment and books nothing', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 50000);
    const ev = event('payment.captured', {
      gatewayPaymentId: p.gatewayPaymentId,
      reference: p.id,
      amount: p.amount,
      currency: 'USD',
    });
    await postWebhook(app, 'swiftpay', ev);
    const stored = await WebhookEvent.findOne({ eventId: ev.id }).lean();
    expect(stored?.status).toBe('ignored');
    expect(stored?.note).toBe('anomaly:currency_mismatch');
    expect((await Payment.findById(p.id).lean())?.status).toBe('pending');
    expect(await JournalEntry.countDocuments({ 'refs.paymentId': p.id })).toBe(0);
  });
});
