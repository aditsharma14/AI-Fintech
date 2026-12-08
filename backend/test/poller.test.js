// Status poller: applies gateway answers for stuck payments, expires after 15 minutes, races safely with webhooks.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { pollPendingPayments } from '../src/workers/paymentPoller.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

const MIN = 60_000;

/** A payment whose last update was `ageMs` ago, so the poller treats it as stuck. */
async function stuckPayment(/** @type {number} */ ageMs, /** @type {string} */ gw = 'upislow') {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 80000, gw);
  const past = new Date(Date.now() - ageMs);
  await Payment.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(p.id) },
    { $set: { updatedAt: past, createdAt: past } },
  );
  return { ...m, p };
}

describe('pollPendingPayments', () => {
  it('ignores payments younger than 60 seconds', async () => {
    const { p } = await stuckPayment(30_000);
    gateway.setStatus(p.gatewayPaymentId, 'captured');
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(p.id))?.status).toBe('pending');
  });

  it('captures when the gateway says captured, with the same ledger postings as a webhook', async () => {
    const { p, merchantId } = await stuckPayment(5 * MIN);
    gateway.setStatus(p.gatewayPaymentId, 'captured');
    const summary = await pollPendingPayments({ gatewayClient: gateway });
    expect(summary.captured).toBeGreaterThanOrEqual(1);
    expect((await Payment.findById(p.id))?.status).toBe('captured');
    expect(await JournalEntry.countDocuments({ merchantId, reference: p.id })).toBe(2);
  });

  it('fails the payment when the gateway says failed', async () => {
    const { p } = await stuckPayment(5 * MIN);
    gateway.setStatus(p.gatewayPaymentId, 'failed');
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(p.id))?.status).toBe('failed');
  });

  it('leaves a still-pending payment alone before 15 minutes, expires it after', async () => {
    const young = await stuckPayment(10 * MIN);
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(young.p.id))?.status).toBe('pending');

    const old = await stuckPayment(16 * MIN);
    await pollPendingPayments({ gatewayClient: gateway });
    const expired = await Payment.findById(old.p.id);
    expect(expired?.status).toBe('expired');
    expect(expired?.history.at(-1)?.reason).toBe('poller_expired');
  });

  it('is a no-op when a webhook already captured the payment (race-safe, one ledger posting)', async () => {
    const { p, merchantId } = await stuckPayment(5 * MIN);
    await postWebhook(app, 'upislow', capturedEvent(p));
    gateway.setStatus(p.gatewayPaymentId, 'captured');
    const summary = await pollPendingPayments({ gatewayClient: gateway });
    expect(summary.captured).toBe(0);
    expect(await JournalEntry.countDocuments({ merchantId, reference: p.id })).toBe(2);
  });

  it('keeps going when the gateway status call fails', async () => {
    const { p } = await stuckPayment(5 * MIN);
    const broken = {
      ...gateway,
      getStatus: async () => {
        throw new Error('down');
      },
    };
    const summary = await pollPendingPayments({ gatewayClient: broken });
    expect(summary.checked).toBeGreaterThanOrEqual(1);
    expect((await Payment.findById(p.id))?.status).toBe('pending');
  });
});
