// A refund held for a gateway mismatch leaves the resolver's queue, has one exception, and a human settles or releases it from the product (audit round 2, item 6).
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
import { resolveRefunds } from '../src/workers/refundResolver.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A captured payment and a refund of 20000 whose outcome is unknown. */
async function unknownRefund(
  /** @type {Awaited<ReturnType<typeof registerMerchant>> | undefined} */ owner = undefined,
) {
  const m = owner ?? (await registerMerchant(app));
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  gateway.setRefundMode('timeout_before_processing');
  const res = await request(app)
    .post(`/api/v1/payments/${p.id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount: 20000 });
  gateway.setRefundMode('ok');
  return { m, p, auth, refundId: String(res.body.data.id) };
}
/** The gateway reports a refund of the wrong amount, and the resolver sees it. @param {string} refundId */
async function holdIt(refundId, limit = 50) {
  gateway.refunds.set(refundId, { refundId: `gwr_${refundId}`, amount: 5 });
  await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit });
}
const exceptionOf = (/** @type {string} */ refundId) =>
  ReconException.find({ reference: refundId, reason: 'refund_mismatch' }).lean();

describe('a held refund is out of the resolver queue', () => {
  it('50-style starvation: held refunds do not crowd a healthy one out of a pass', async () => {
    const heldIds = [];
    for (let i = 0; i < 3; i++) heldIds.push((await unknownRefund()).refundId);
    for (const id of heldIds) gateway.refunds.set(id, { refundId: `gwr_${id}`, amount: 5 });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 3 });
    const healthy = await unknownRefund();
    gateway.refunds.set(healthy.refundId, { refundId: `gwr_${healthy.refundId}`, amount: 20000 });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 3 });
    expect((await Refund.findById(healthy.refundId))?.status).toBe('processed');
    for (const id of heldIds) expect((await Refund.findById(id))?.status).not.toBe('processed');
  });

  it('keeps ONE exception per refund however often the gateway repeats itself', async () => {
    const { p, refundId } = await unknownRefund();
    await holdIt(refundId);
    await holdIt(refundId);
    for (let i = 0; i < 2; i++)
      await postWebhook(
        app,
        'swiftpay',
        event('refund.processed', {
          gatewayPaymentId: p.gatewayPaymentId,
          refundId: `gwr_${refundId}`,
          reference: refundId,
          amount: 5,
          currency: 'INR',
        }),
      );
    expect(await exceptionOf(refundId)).toHaveLength(1);
  });

  it('shows on the payment that the refund is held', async () => {
    const { p, auth, refundId } = await unknownRefund();
    await holdIt(refundId);
    const res = await request(app).get(`/api/v1/payments/${p.id}`).set(auth);
    expect(res.body.data.refunds.find((/** @type {any} */ r) => r.id === refundId).held).toBe(true);
  });
});

describe('a human ends a held refund', () => {
  /** @param {Awaited<ReturnType<typeof unknownRefund>>} r */
  async function heldAndResolver(r) {
    await holdIt(r.refundId);
    const ex = (await exceptionOf(r.refundId))[0];
    return (/** @type {object} */ body) =>
      request(app)
        .post(`/api/v1/reconciliation/exceptions/${ex._id}/resolve`)
        .set(r.auth)
        .send(body);
  }

  it('needs an explicit outcome', async () => {
    const r = await unknownRefund();
    const resolve = await heldAndResolver(r);
    for (const body of [{ note: 'x' }, { note: 'x', outcome: 'not_charged' }])
      expect((await resolve(body)).status).toBe(400);
    expect((await exceptionOf(r.refundId))[0].status).toBe('open');
  });

  it('"settle" books the refund as requested, audited, and it never reopens', async () => {
    const r = await unknownRefund();
    const resolve = await heldAndResolver(r);
    const res = await resolve({
      note: 'gateway dashboard shows 200.00 refunded',
      outcome: 'settle',
    });
    expect(res.status).toBe(200);
    expect((await Refund.findById(r.refundId))?.status).toBe('processed');
    const pay = await Payment.findById(r.p.id).lean();
    expect(pay).toMatchObject({
      status: 'partially_refunded',
      refundedAmount: 20000,
      refundPending: 0,
    });
    expect(
      await AuditEntry.countDocuments({
        merchantId: r.m.merchantId,
        action: 'reconciliation.resolve',
      }),
    ).toBe(1);
    // The same bad event arriving again opens nothing new.
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: r.p.gatewayPaymentId,
        refundId: `gwr_${r.refundId}`,
        reference: r.refundId,
        amount: 5,
        currency: 'INR',
      }),
    );
    expect((await exceptionOf(r.refundId)).filter((e) => e.status === 'open')).toHaveLength(0);
  });

  it('"release" cancels the reservation: refund failed, money refundable again, audited', async () => {
    const r = await unknownRefund();
    const resolve = await heldAndResolver(r);
    const res = await resolve({ note: 'gateway never refunded', outcome: 'release' });
    expect(res.status).toBe(200);
    expect((await Refund.findById(r.refundId))?.status).toBe('failed');
    const pay = await Payment.findById(r.p.id).lean();
    expect(pay).toMatchObject({ status: 'captured', refundedAmount: 0, refundPending: 0 });
    const detail = await request(app).get(`/api/v1/payments/${r.p.id}`).set(r.auth);
    expect(detail.body.data.refundableAmount).toBe(50000);
    expect(
      await AuditEntry.countDocuments({
        merchantId: r.m.merchantId,
        action: 'reconciliation.resolve',
      }),
    ).toBe(1);
  });
});
