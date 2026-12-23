// A payment held for a capture mismatch can be ended by a human from the product, with an explicit outcome, and never books money (audit round 2, item 5).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { AuditEntry } from '../src/models/auditEntry.js';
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

/** A pending payment the gateway reports as captured for 100 paise: held. */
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
  const auth = { Authorization: `Bearer ${m.token}` };
  const resolve = (/** @type {object} */ body) =>
    request(app).post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`).set(auth).send(body);
  return { m, p, ex, auth, resolve };
}
const books = (/** @type {string} */ id) => JournalEntry.countDocuments({ reference: id });

describe('resolving a capture_mismatch exception', () => {
  it('needs an explicit outcome; a note alone changes nothing', async () => {
    const { p, ex, resolve } = await held();
    for (const body of [{ note: 'looked' }, { note: 'looked', outcome: 'paid' }])
      expect((await resolve(body)).status, JSON.stringify(body)).toBe(400);
    expect((await ReconException.findById(ex?._id))?.status).toBe('open');
    expect((await Payment.findById(p.id))?.captureHold).toBeTruthy();
  });

  for (const outcome of ['customer_refunded_at_gateway', 'not_charged']) {
    it(`"${outcome}" closes the payment, clears the hold and frees the order, in one audited step, booking nothing`, async () => {
      const { m, p, ex, auth, resolve } = await held();
      const res = await resolve({ note: 'checked the gateway dashboard', outcome });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'resolved', outcome });
      const row = await Payment.findById(p.id).lean();
      expect(row?.status).toBe('expired');
      expect(row?.captureHold).toBeUndefined();
      expect(await books(p.id)).toBe(0);
      expect((await ReconException.findById(ex?._id))?.status).toBe('resolved');
      const audit = await AuditEntry.findOne({
        merchantId: m.merchantId,
        'target.id': String(ex?._id),
      }).lean();
      expect(audit).toMatchObject({ action: 'reconciliation.resolve', after: { outcome } });
      // The order is free again: a new attempt is accepted instead of ORDER_HAS_ACTIVE_PAYMENT.
      const again = await request(app)
        .post(`/api/v1/orders/${p.orderId}/payments`)
        .set(auth)
        .send({ gateway: 'swiftpay' });
      expect(again.status).toBe(201);
    });
  }

  it('shows the hold on the payment', async () => {
    const { p, auth } = await held();
    const res = await request(app).get(`/api/v1/payments/${p.id}`).set(auth);
    expect(res.body.data.captureHold).toMatchObject({ reason: 'capture_mismatch' });
  });

  it('a later CORRECT capture of a released payment is booked and refunded automatically, like any late capture', async () => {
    const { p, resolve } = await held();
    await resolve({ note: 'not charged', outcome: 'not_charged' });
    const res = await postWebhook(app, 'upislow', capturedEvent(p));
    expect(res.status).toBe(200);
    const note = (await WebhookEvent.findOne({ gateway: 'upislow' }).sort({ _id: -1 }))?.note;
    expect(note).toBe('anomaly:late_capture_auto_refund');
    expect(await Refund.countDocuments({ paymentId: p.id, orphan: true })).toBe(1);
    expect((await Payment.findById(p.id))?.status).toBe('expired');
  });

  it('a matching capture that arrives while the payment is still held books it, clears the hold and closes the exception', async () => {
    const { p, ex } = await held();
    await postWebhook(app, 'upislow', capturedEvent(p));
    const row = await Payment.findById(p.id).lean();
    expect(row?.status).toBe('captured');
    expect(row?.captureHold).toBeUndefined();
    expect(await books(p.id)).toBe(2);
    expect(await ReconException.findById(ex?._id)).toMatchObject({
      status: 'resolved',
      outcome: 'matching_capture',
    });
  });

  it('a later WRONG capture of a released payment is held again for a human', async () => {
    const { p, resolve } = await held();
    await resolve({ note: 'not charged', outcome: 'not_charged' });
    await postWebhook(app, 'upislow', {
      ...capturedEvent(p),
      data: { ...capturedEvent(p).data, amount: 7 },
    });
    const open = await ReconException.find({
      reference: p.id,
      reason: 'capture_mismatch',
      status: 'open',
    });
    expect(open).toHaveLength(1);
    expect(await books(p.id)).toBe(0);
  });

  it('another merchant cannot resolve it', async () => {
    const { ex, p } = await held();
    const viewer = await registerMerchant(app);
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set('Authorization', `Bearer ${viewer.token}`)
      .send({ note: 'x', outcome: 'not_charged' });
    expect(res.status).toBe(404); // another merchant's exception does not exist for them
    expect((await Payment.findById(p.id))?.captureHold).toBeTruthy();
  });
});
