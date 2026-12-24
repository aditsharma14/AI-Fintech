// A capture the human said was already refunded at the gateway is never refunded again automatically (audit round 3, item 1).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { pollPendingPayments } from '../src/workers/paymentPoller.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A pending payment the gateway reports as captured for the wrong amount: held. */
async function held() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 50000, 'upislow');
  const past = new Date(Date.now() - 5 * 60_000);
  await Payment.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(p.id) },
    { $set: { updatedAt: past, createdAt: past } },
  );
  gateway.setStatus(p.gatewayPaymentId, 'captured');
  gateway.setObserved(p.gatewayPaymentId, { amount: 100, currency: 'INR' });
  await pollPendingPayments({ gatewayClient: gateway });
  const ex = await ReconException.findOne({ reference: p.id, reason: 'capture_mismatch' });
  const resolve = (/** @type {string} */ outcome) =>
    request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set('Authorization', `Bearer ${m.token}`)
      .send({ note: 'checked the gateway dashboard', outcome });
  return { p, resolve };
}
const lastNote = () => WebhookEvent.findOne({ gateway: 'upislow' }).sort({ _id: -1 });

describe('a correct capture after a human recorded the customer was refunded at the gateway', () => {
  it('is not refunded again: nothing is booked, no refund is reserved, and a person is asked to look', async () => {
    const { p, resolve } = await held();
    expect((await resolve('customer_refunded_at_gateway')).status).toBe(200);
    const res = await postWebhook(app, 'upislow', capturedEvent(p));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('processed');
    expect((await lastNote())?.note).toBe('anomaly:capture_after_manual_refund');
    expect(await Refund.countDocuments({ paymentId: p.id })).toBe(0);
    expect(await JournalEntry.countDocuments({ reference: p.id })).toBe(0);
    expect((await Payment.findById(p.id))?.status).toBe('expired');
    const ex = await ReconException.findOne({
      reference: p.id,
      reason: 'capture_after_manual_refund',
    });
    expect(ex?.status).toBe('open');
    expect(ex?.note).toBe(
      'the gateway reports a correct capture, but a person already recorded that the customer was refunded at the gateway',
    );
  });

  it('sending the same capture twice opens one exception', async () => {
    const { p, resolve } = await held();
    await resolve('customer_refunded_at_gateway');
    await postWebhook(app, 'upislow', capturedEvent(p));
    await postWebhook(app, 'upislow', capturedEvent(p));
    expect(
      await ReconException.countDocuments({
        reference: p.id,
        reason: 'capture_after_manual_refund',
      }),
    ).toBe(1);
  });

  it('is still refunded automatically when the human said the customer was not charged', async () => {
    const { p, resolve } = await held();
    await resolve('not_charged');
    await postWebhook(app, 'upislow', capturedEvent(p));
    expect((await lastNote())?.note).toBe('anomaly:late_capture_auto_refund');
    expect(await Refund.countDocuments({ paymentId: p.id, orphan: true })).toBe(1);
  });
});
