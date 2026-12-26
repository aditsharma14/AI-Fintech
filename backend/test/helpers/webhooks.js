// Test helpers for signed gateway webhooks and for getting a payment into a given state.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { assertAnswered } from './testApp.js';
import { SIGNATURE_HEADER, signHeader } from '../../src/lib/webhookSignature.js';

export const SECRETS = {
  swiftpay: 'whsec_dev_swiftpay',
  flakypay: 'whsec_dev_flakypay',
  upislow: 'whsec_dev_upislow',
};

/** @param {string} type @param {Record<string, unknown>} data @param {string} [id] */
export const event = (type, data, id = `evt_${randomUUID()}`) => ({
  id,
  type,
  createdAt: new Date().toISOString(),
  data,
});

/**
 * POSTs a webhook signed with the gateway's secret, exactly like the mock gateway does.
 * @param {import('express').Express} app @param {string} gateway @param {object} body
 * @param {{ secret?: string, signedAt?: number, rawOverride?: string, signOverride?: boolean }} [opts]
 */
export function postWebhook(app, gateway, body, opts = {}) {
  const raw = opts.rawOverride ?? JSON.stringify(body);
  const secret = opts.secret ?? SECRETS[/** @type {keyof typeof SECRETS} */ (gateway)] ?? 'unused';
  return request(app)
    .post(`/api/v1/webhooks/${gateway}`)
    .set('content-type', 'application/json')
    .set(
      SIGNATURE_HEADER,
      signHeader(secret, opts.signOverride ? raw : JSON.stringify(body), opts.signedAt),
    )
    .send(raw);
}

/** @param {{ id: string, gatewayPaymentId: string, amount: number }} p @param {string} [id] */
export const capturedEvent = (p, id) =>
  event(
    'payment.captured',
    { gatewayPaymentId: p.gatewayPaymentId, reference: p.id, amount: p.amount, currency: 'INR' },
    id,
  );

/** Creates an order + pending payment through the real API. */
export async function pendingPayment(
  /** @type {import('express').Express} */ app,
  /** @type {string} */ token,
  /** @type {number} */ amount = 100000,
  /** @type {string} */ gateway = 'swiftpay',
) {
  const auth = { Authorization: `Bearer ${token}` };
  const order = await request(app).post('/api/v1/orders').set(auth).send({ amount });
  assertAnswered(order, 'create order');
  const res = await request(app)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth)
    .send({ gateway });
  assertAnswered(res, 'create payment');
  return /** @type {{ id: string, gatewayPaymentId: string, amount: number, status: string, orderId: string }} */ (
    res.body.data
  );
}
