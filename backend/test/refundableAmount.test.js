// "Refund everything left" and the refundable figure shown to the merchant both subtract open disputes (audit round 1, item 3).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(fakeGateway()));
});
afterAll(stopTestApp);

/** A captured 100000 payment with a 40000 dispute open. */
async function disputed() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 100000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  await postWebhook(
    app,
    'swiftpay',
    event('dispute.opened', {
      gatewayPaymentId: p.gatewayPaymentId,
      disputeId: `dp_${p.id}`,
      currency: 'INR',
      amount: 40000,
    }),
  );
  return { ...m, p, auth: { Authorization: `Bearer ${m.token}` } };
}

describe('refundable amount', () => {
  it('the payment API returns refundable, pending and disputed amounts', async () => {
    const { p, auth } = await disputed();
    const res = await request(app).get(`/api/v1/payments/${p.id}`).set(auth);
    expect(res.body.data).toMatchObject({
      amount: 100000,
      refundedAmount: 0,
      refundPending: 0,
      disputedAmount: 40000,
      refundableAmount: 60000,
    });
  });

  it('a refund with no amount refunds what is left after the dispute, not the whole payment', async () => {
    const { p, auth } = await disputed();
    const res = await request(app)
      .post(`/api/v1/payments/${p.id}/refunds`)
      .set(auth)
      .set('Idempotency-Key', `rk-${p.id}`)
      .send({});
    expect(res.status).toBe(202);
    expect(res.body.data.amount).toBe(60000);
    const after = await request(app).get(`/api/v1/payments/${p.id}`).set(auth);
    expect(after.body.data).toMatchObject({ refundPending: 60000, refundableAmount: 0 });
  });
});
