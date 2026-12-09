// Merchant-payment risk features: velocity per merchant/card token/IP, amount vs merchant median, new device; raw identifiers are never stored.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { Payment } from '../src/models/payment.js';
import { scorePayments } from '../src/workers/riskScorer.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** Creates an order and a payment with optional risk context; returns the HTTP response. */
async function pay(
  /** @type {string} */ token,
  /** @type {number} */ amount,
  /** @type {object} */ riskContext = {},
) {
  const order = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount });
  return request(app)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(token))
    .send({ gateway: 'swiftpay', ...(Object.keys(riskContext).length ? { riskContext } : {}) });
}

/** Runs one scoring pass and returns what the AI was asked, in scoring order. */
async function scored(/** @type {string} */ merchantId) {
  /** @type {any[]} */
  const inputs = [];
  await scorePayments({
    merchantId,
    aiClient: {
      score: async (i) => (
        inputs.push(i),
        { riskScore: 0.1, decision: /** @type {const} */ ('allow'), topReasons: [] }
      ),
    },
  });
  return inputs;
}

describe('risk context capture', () => {
  it('stores only salted hashes of the IP, device and card token, never the raw values', async () => {
    const m = await registerMerchant(app);
    const res = await pay(m.token, 5000, {
      customerIp: '203.0.113.9',
      deviceId: 'dev-abc',
      cardToken: 'tok_secret123',
    });
    expect(res.status).toBe(201);
    const doc = await Payment.findById(res.body.data.id).lean();
    const stored = JSON.stringify(doc);
    for (const raw of ['203.0.113.9', 'dev-abc', 'tok_secret123'])
      expect(stored).not.toContain(raw);
    expect(doc?.riskContext?.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(res.body)).not.toContain('203.0.113.9');
  });

  it('is optional, and rejects unknown keys and oversized values', async () => {
    const m = await registerMerchant(app);
    expect((await pay(m.token, 5000)).status).toBe(201);
    expect((await pay(m.token, 5000, { customerIp: 'x'.repeat(100) })).status).toBe(400);
    expect((await pay(m.token, 5000, { cvv: '123' })).status).toBe(400);
  });
});

describe('features sent to the AI', () => {
  it('counts velocity per card token and IP within the hour, including the payment being scored', async () => {
    const m = await registerMerchant(app);
    for (let i = 0; i < 3; i++)
      await pay(m.token, 1000, { cardToken: 'tok_a', customerIp: '1.2.3.4', deviceId: 'd1' });
    await pay(m.token, 1000, { cardToken: 'tok_b', customerIp: '5.6.7.8', deviceId: 'd1' });
    const inputs = await scored(m.merchantId);
    expect(inputs.map((i) => i.tokenVelocity1h)).toEqual([1, 2, 3, 1]);
    expect(inputs.map((i) => i.ipVelocity1h)).toEqual([1, 2, 3, 1]);
    expect(inputs.map((i) => i.merchantVelocity1h)).toEqual([1, 2, 3, 4]);
  });

  it('flags a device as new only the first time this merchant sees it; no device means not new', async () => {
    const m = await registerMerchant(app);
    await pay(m.token, 1000, { deviceId: 'd1' });
    await pay(m.token, 1000, { deviceId: 'd1' });
    await pay(m.token, 1000, { deviceId: 'd2' });
    await pay(m.token, 1000);
    expect((await scored(m.merchantId)).map((i) => i.newDevice)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it("is tenant-scoped: another merchant using the same token does not raise this merchant's velocity", async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    await pay(b.token, 1000, { cardToken: 'tok_shared' });
    await pay(a.token, 1000, { cardToken: 'tok_shared' });
    expect((await scored(a.merchantId))[0].tokenVelocity1h).toBe(1);
  });

  it("compares the amount with the merchant's median of earlier payments, and is 1 with too little history", async () => {
    const m = await registerMerchant(app);
    for (const amount of [1000, 1200, 800, 1000, 900]) await pay(m.token, amount);
    await pay(m.token, 10000);
    const ratios = (await scored(m.merchantId)).map((i) => i.amountToMedianRatio);
    expect(ratios.slice(0, 5)).toEqual([1, 1, 1, 1, 1]); // fewer than 5 earlier payments: unknown
    expect(ratios[5]).toBeCloseTo(10, 5); // median of [1000,1200,800,1000,900] is 1000
  });
});
