// Failure drill: a webhook that crashes the handler on every delivery must not corrupt state, must not block others, and the poller must still settle the payment (D80).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { pollPendingPayments } from '../src/workers/paymentPoller.js';
import * as settlement from '../src/services/settlementService.js';

vi.mock('../src/services/settlementService.js', async (importOriginal) => {
  const real = /** @type {typeof import('../src/services/settlementService.js')} */ (
    await importOriginal()
  );
  return { ...real, capture: vi.fn(real.capture) };
});

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

describe('poison webhook', () => {
  it('fails closed on every delivery, never blocks a healthy payment, and the poller settles it once the bug is gone', async () => {
    const m = await registerMerchant(app);
    const poisoned = await pendingPayment(app, m.token, 50000);
    const healthy = await pendingPayment(app, m.token, 12000);
    const real = vi.mocked(settlement.capture).getMockImplementation();
    let poison = true;
    vi.mocked(settlement.capture).mockImplementation(async (p, session, seen) => {
      if (poison && String(p._id) === poisoned.id)
        throw new TypeError('handler bug on this payment');
      return /** @type {NonNullable<typeof real>} */ (real)(p, session, seen);
    });

    const body = capturedEvent(poisoned);
    for (let i = 0; i < 3; i++) {
      expect((await postWebhook(app, 'swiftpay', body)).status).toBeGreaterThanOrEqual(500);
    }
    // Nothing half applied, and the other payment is not held up by the poison one.
    expect((await Payment.findById(poisoned.id).lean())?.status).toBe('pending');
    expect(await JournalEntry.countDocuments({ reference: poisoned.id })).toBe(0);
    expect((await postWebhook(app, 'swiftpay', capturedEvent(healthy))).status).toBe(200);
    expect((await Payment.findById(healthy.id).lean())?.status).toBe('captured');
    const stuck = await WebhookEvent.findOne({ eventId: body.id }).lean();
    expect(['received', 'processing']).toContain(stuck?.status); // not wrongly marked processed

    // The poller also hits the bug, survives it, and leaves the payment pending.
    await Payment.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(poisoned.id) },
      { $set: { updatedAt: new Date(Date.now() - 300_000) } },
    );
    gateway.setStatus(poisoned.gatewayPaymentId, 'captured');
    await pollPendingPayments({ gatewayClient: gateway }).catch(() => {});
    expect((await Payment.findById(poisoned.id).lean())?.status).toBe('pending');

    poison = false; // the bug is fixed and deployed
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(poisoned.id).lean())?.status).toBe('captured');
    expect(await JournalEntry.countDocuments({ reference: poisoned.id })).toBe(2);

    // The gateway finally redelivers the original event: it applies nothing a second time.
    expect((await postWebhook(app, 'swiftpay', body)).status).toBe(200);
    expect(await JournalEntry.countDocuments({ reference: poisoned.id })).toBe(2);
    expect(await checkInvariants()).toEqual([]);
  });
});
