// The dispute-review check and the refund reservation are one decision: they cannot both pass (audit round 3, item 3).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import * as disputes from '../src/services/disputeService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function captured() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 100000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, p, auth };
}
const refund = (/** @type {{ p: { id: string }, auth: Record<string, string> }} */ c) =>
  request(app)
    .post(`/api/v1/payments/${c.p.id}/refunds`)
    .set(c.auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount: 1000 });
const badDispute = (/** @type {string} */ gatewayPaymentId) =>
  event('dispute.opened', { disputeId: `dp_${randomUUID()}`, amount: 40000, gatewayPaymentId });

describe('a dispute event that cannot be booked, racing a refund request', () => {
  it('forced order: the exception commits after the refund request has passed its check, and the refund is still refused', async () => {
    const c = await captured();
    const doc = await Payment.findById(c.p.id).lean();
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      // The dispute event's transaction has raised the exception but not yet committed.
      await disputes.onOpened(
        { disputeId: 'dp_forced', amount: 40000 },
        /** @type {any} */ (doc),
        session,
      );
      const pending = refund(c).then((r) => r);
      await new Promise((r) => setTimeout(r, 700));
      await session.commitTransaction();
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAYMENT_UNDER_REVIEW');
    } finally {
      await session.endSession();
    }
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect((await Payment.findById(c.p.id))?.refundPending).toBe(0);
    expect(await ReconException.countDocuments({ reference: c.p.id, status: 'open' })).toBe(1);
  });

  it('20 simultaneous rounds: never an error other than the refusal, and the books always agree with the refunds', async () => {
    for (let i = 0; i < 20; i++) {
      const c = await captured();
      const [hook, ask] = await Promise.all([
        postWebhook(app, 'swiftpay', badDispute(c.p.gatewayPaymentId)),
        refund(c),
      ]);
      expect(hook.status, `round ${i}`).toBe(200);
      expect([201, 202, 409], `round ${i}: ${JSON.stringify(ask.body)}`).toContain(ask.status);
      const made = await Refund.find({ paymentId: c.p.id }).lean();
      expect(made.length, `round ${i}`).toBe(ask.status === 409 ? 0 : 1);
      const row = await Payment.findById(c.p.id).lean();
      expect(row?.refundPending ?? 0, `round ${i}`).toBe(
        made
          .filter((r) => r.status === 'pending' || r.status === 'unknown')
          .reduce((n, r) => n + r.amount, 0),
      );
      expect(
        await ReconException.countDocuments({
          reference: c.p.id,
          reason: 'dispute_anomaly',
          status: 'open',
        }),
        `round ${i}`,
      ).toBe(1);
      // Once the exception is open, no further refund can pass.
      expect((await refund(c)).status, `round ${i}`).toBe(409);
    }
  });
});
