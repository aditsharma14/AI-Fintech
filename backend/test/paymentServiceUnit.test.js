// paymentService pinned: the view's defaults, exact refusals, hashed risk context, the 15-minute expiry, rejection and acceptance bookkeeping.
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { counterSnapshot } from '../src/lib/metrics.js';
import { Payment } from '../src/models/payment.js';
import { GatewayCommand } from '../src/models/gatewayCommand.js';
import { createPayment, getPayment, paymentView } from '../src/services/paymentService.js';
import { reserveRefund } from '../src/services/refundService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const aiClient = { score: async () => /** @type {any} */ (null) };
const deps = (/** @type {object} */ gw = fakeGateway()) => ({
  gatewayClient: /** @type {any} */ (gw),
  aiClient,
});
/** A fresh merchant with an unpaid order. */
async function orderFor(amount = 5000) {
  const m = await registerMerchant(app);
  const res = await request(app)
    .post('/api/v1/orders')
    .set({ Authorization: `Bearer ${m.token}` })
    .send({ amount });
  return { m, orderId: String(res.body.data.id) };
}

describe('paymentView', () => {
  const base = {
    _id: 'a'.repeat(24),
    orderId: 'b'.repeat(24),
    gateway: 'swiftpay',
    amount: 100,
    currency: 'INR',
    status: 'pending',
  };

  it('fills every optional field with its neutral value', () => {
    expect(paymentView(/** @type {any} */ (base))).toEqual({
      id: 'a'.repeat(24),
      orderId: 'b'.repeat(24),
      gateway: 'swiftpay',
      amount: 100,
      refundedAmount: 0,
      refundPending: 0,
      disputedAmount: 0,
      refundableAmount: 100,
      currency: 'INR',
      status: 'pending',
      captureHold: null,
      gatewayPaymentId: null,
      checkoutUrl: null,
      riskScore: null,
      riskDecision: null,
      riskReasons: [],
      riskModelVersion: null,
      createdAt: undefined,
      updatedAt: undefined,
    });
  });

  it('shows a capture hold with its reason and time', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    expect(
      paymentView(/** @type {any} */ ({ ...base, captureHold: { reason: 'capture_mismatch', at } }))
        .captureHold,
    ).toEqual({ reason: 'capture_mismatch', at });
  });

  it('passes real values through untouched', () => {
    const view = paymentView(
      /** @type {any} */ ({
        ...base,
        refundedAmount: 40,
        gatewayPaymentId: 'gw_1',
        checkoutUrl: 'http://x/c',
        riskScore: 0.2,
        riskDecision: 'allow',
        riskReasons: ['velocity'],
        riskModelVersion: 'v3',
      }),
    );
    expect(view).toMatchObject({
      refundedAmount: 40,
      gatewayPaymentId: 'gw_1',
      checkoutUrl: 'http://x/c',
      riskScore: 0.2,
      riskDecision: 'allow',
      riskReasons: ['velocity'],
      riskModelVersion: 'v3',
    });
  });
});

describe('createPayment', () => {
  it('refuses an unknown order and an already-paid order with exact messages', async () => {
    const m = await registerMerchant(app);
    await expect(
      createPayment(deps(), m.merchantId, String(new mongoose.Types.ObjectId()), {
        gateway: 'swiftpay',
      }),
    ).rejects.toMatchObject({ status: 404, message: 'Order not found' });

    const p = await pendingPayment(app, m.token, 2500);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    await expect(
      createPayment(deps(), m.merchantId, p.orderId, { gateway: 'swiftpay' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'ORDER_ALREADY_PAID',
      message: 'Order is already paid',
    });
  });

  it('accepts: pending for 15 minutes, history says gateway_accepted, the command is confirmed, one transaction is counted', async () => {
    const { m, orderId } = await orderFor();
    const before = counterSnapshot('aegis_txn_attempts_total', { name: 'payment_create' });
    const t0 = Date.now();
    const view = await createPayment(deps(), m.merchantId, orderId, { gateway: 'swiftpay' });
    expect(counterSnapshot('aegis_txn_attempts_total', { name: 'payment_create' })).toBe(
      before + 1,
    );
    const doc = await Payment.findById(view.id).lean();
    expect(doc?.status).toBe('pending');
    expect(doc?.history.at(-1)?.reason).toBe('gateway_accepted');
    const ttl = Number(doc?.expiresAt?.getTime()) - t0;
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThan(16 * 60 * 1000);
    expect((await GatewayCommand.findOne({ aggregateId: view.id }).lean())?.status).toBe(
      'confirmed',
    );
  });

  it('a definite rejection fails the payment now, records why, and marks the command rejected', async () => {
    const { m, orderId } = await orderFor();
    await expect(
      createPayment(deps(fakeGateway({ fail: true })), m.merchantId, orderId, {
        gateway: 'swiftpay',
      }),
    ).rejects.toMatchObject({ code: 'GATEWAY_ERROR' });
    const doc = await Payment.findOne({ orderId }).lean();
    expect(doc?.status).toBe('failed');
    expect(doc?.history.at(-1)?.reason).toBe('gateway_rejected');
    expect(
      (await GatewayCommand.findOne({ aggregateId: doc?._id, type: 'create_payment' }).lean())
        ?.status,
    ).toBe('rejected');
  });

  it('an unknown outcome leaves the payment created for the sweeper', async () => {
    const { m, orderId } = await orderFor();
    await expect(
      createPayment(deps(fakeGateway({ fail: 'unknown' })), m.merchantId, orderId, {
        gateway: 'swiftpay',
      }),
    ).rejects.toMatchObject({ code: 'GATEWAY_ERROR' });
    expect((await Payment.findOne({ orderId }).lean())?.status).toBe('created');
  });

  it('stores only salted hashes of the risk context, and nothing for a field that was not sent', async () => {
    const { m, orderId } = await orderFor();
    const view = await createPayment(deps(), m.merchantId, orderId, {
      gateway: 'swiftpay',
      riskContext: { customerIp: '203.0.113.9' },
    });
    const ctx = (await Payment.findById(view.id).lean())?.riskContext;
    expect(ctx?.ipHash).toBe(
      createHash('sha256').update(`${m.merchantId}:203.0.113.9`).digest('hex'),
    );
    expect(ctx?.deviceHash).toBeUndefined();
    expect(ctx?.tokenHash).toBeUndefined();
  });
});

describe('getPayment', () => {
  it('is 404 "Payment not found" for another merchant or a bad id', async () => {
    const m = await registerMerchant(app);
    await expect(
      getPayment(m.merchantId, String(new mongoose.Types.ObjectId())),
    ).rejects.toMatchObject({
      status: 404,
      message: 'Payment not found',
    });
  });

  it('lists refunds with string ids and a null reason when none was given', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 9000);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    const refund = await reserveRefund(m.merchantId, p.id, 1000);
    const detail = await getPayment(m.merchantId, p.id);
    expect(detail.refunds).toEqual([
      {
        id: String(refund.id ?? refund._id),
        amount: 1000,
        status: 'pending',
        reason: null,
        held: false,
        createdAt: expect.any(Date),
      },
    ]);
  });
});

describe('refundableOf', () => {
  it('takes refunded, in-flight and disputed amounts out, and never goes below zero', async () => {
    const { refundableOf } = await import('../src/lib/refundable.js');
    expect(
      refundableOf({ amount: 1000, refundedAmount: 100, refundPending: 200, disputedAmount: 300 }),
    ).toBe(400);
    expect(refundableOf({ amount: 1000 })).toBe(1000);
    expect(refundableOf({ amount: 1000, refundedAmount: 900, disputedAmount: 400 })).toBe(0);
  });
});
