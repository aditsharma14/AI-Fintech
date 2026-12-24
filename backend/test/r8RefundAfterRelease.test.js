// A refund the gateway confirms after we released or lost it is never ignored: it opens an exception, stops refunds on the payment, and a person books what really happened (audit round 4, item 2).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { AuditEntry } from '../src/models/auditEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** @param {Record<string, string>} auth @param {string} id @param {number} [amount] */
const askRefund = (auth, id, amount = 20000) =>
  request(app)
    .post(`/api/v1/payments/${id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

/** A captured payment and a refund of 20000 that ends up released (failed). */
async function releasedRefund(/** @type {'held' | 'rejected'} */ how) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  if (how === 'rejected') gateway.setRefundMode('reject');
  else gateway.setRefundMode('timeout_before_processing');
  const res = await askRefund(auth, p.id);
  gateway.setRefundMode('ok');
  const refundId = String(res.body.data?.id ?? (await Refund.findOne({ paymentId: p.id }))?._id);
  if (how === 'held') {
    gateway.refunds.set(refundId, { refundId: `gwr_${refundId}`, amount: 5 });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    const ex = await ReconException.findOne({ reference: refundId, reason: 'refund_mismatch' });
    const r = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set(auth)
      .send({ note: 'the gateway did not refund', outcome: 'release' });
    expect(r.status).toBe(200);
  }
  expect((await Refund.findById(refundId))?.status).toBe('failed');
  const confirm = event('refund.processed', {
    gatewayPaymentId: p.gatewayPaymentId,
    refundId: `gwr_${refundId}`,
    reference: refundId,
    amount: 20000,
    currency: 'INR',
  });
  await postWebhook(app, 'swiftpay', confirm);
  return { m, auth, p, refundId, confirm };
}
const exceptionOf = (/** @type {string} */ refundId) =>
  ReconException.findOne({ reference: refundId, reason: 'refund_after_release' });

for (const how of /** @type {const} */ (['held', 'rejected'])) {
  describe(`a refund the gateway confirms after we ${how === 'held' ? 'released' : 'saw it rejected'}`, () => {
    it('is not ignored: an exception opens, the refund stays failed, and refunds on the payment stop', async () => {
      const c = await releasedRefund(how);
      expect((await WebhookEvent.findOne({ eventId: c.confirm.id }))?.note).not.toBe(
        'already_applied',
      );
      const ex = await exceptionOf(c.refundId);
      expect(ex?.status).toBe('open');
      expect(String(ex?.paymentId)).toBe(c.p.id);
      expect((await Refund.findById(c.refundId))?.status).toBe('failed');
      const blocked = await askRefund(c.auth, c.p.id, 50000);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe('PAYMENT_UNDER_REVIEW');
    });

    it('one exception however often the event repeats', async () => {
      const c = await releasedRefund(how);
      await postWebhook(app, 'swiftpay', { ...c.confirm, id: `evt_${randomUUID()}` });
      expect(
        await ReconException.countDocuments({
          reference: c.refundId,
          reason: 'refund_after_release',
        }),
      ).toBe(1);
    });

    it('"book_refund" books the refund the gateway made, audited, and refunds can resume on what is left', async () => {
      const c = await releasedRefund(how);
      const ex = await exceptionOf(c.refundId);
      const res = await request(app)
        .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
        .set(c.auth)
        .send({ note: 'confirmed on the gateway dashboard', outcome: 'book_refund' });
      expect(res.status).toBe(200);
      expect((await Refund.findById(c.refundId))?.status).toBe('processed');
      expect(await Payment.findById(c.p.id)).toMatchObject({
        status: 'partially_refunded',
        refundedAmount: 20000,
        refundPending: 0,
      });
      expect(
        await AuditEntry.countDocuments({
          merchantId: c.m.merchantId,
          action: 'reconciliation.resolve',
        }),
      ).toBe(how === 'held' ? 2 : 1);
      expect((await askRefund(c.auth, c.p.id, 30000)).status).toBeLessThan(300);
      expect((await askRefund(c.auth, c.p.id, 1)).status).toBe(400); // nothing left: the booked refund counted
    });
  });
}

describe('a refund confirmed after the money was refunded again', () => {
  it('says so, refuses to book it (never beyond what was captured), and lets a person record what happened', async () => {
    const c = await releasedRefund('rejected');
    const ex = await exceptionOf(c.refundId);
    // The payment was refunded in full some other way while the exception was open: simulate the books.
    await Payment.updateOne(
      { _id: c.p.id },
      { $set: { refundedAmount: 50000, status: 'refunded' } },
    );
    const book = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set(c.auth)
      .send({ note: 'x', outcome: 'book_refund' });
    expect(book.status).toBe(409);
    expect(book.body.error.code).toBe('REFUND_NO_CAPACITY');
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundedAmount: 50000,
      refundPending: 0,
    });
    expect((await Refund.findById(c.refundId))?.status).toBe('failed');
    const done = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set(c.auth)
      .send({
        note: 'refunded twice at the gateway; recovering it there',
        outcome: 'recorded_elsewhere',
      });
    expect(done.status).toBe(200);
    expect((await ReconException.findById(ex?._id))?.status).toBe('resolved');
  });

  it('the exception text says when the payment cannot take the refund any more', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const p = await pendingPayment(app, m.token, 50000);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    gateway.setRefundMode('reject');
    const first = await askRefund(auth, p.id, 50000);
    gateway.setRefundMode('ok');
    const firstId = String((await Refund.findOne({ paymentId: p.id }))?._id ?? first.body.data?.id);
    const again = await askRefund(auth, p.id, 50000); // the whole amount is refundable again
    expect(again.status).toBeLessThan(300);
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: p.gatewayPaymentId,
        refundId: 'gwr_late',
        reference: firstId,
        amount: 50000,
        currency: 'INR',
      }),
    );
    const ex = await ReconException.findOne({ reference: firstId, reason: 'refund_after_release' });
    expect(ex?.note).toMatch(/refunded again|cannot be booked/i);
  });
});
