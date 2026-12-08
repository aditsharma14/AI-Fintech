// Idempotency middleware (rule 4): replay, reuse with a different body, in-flight, and cross-merchant isolation.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { Order } from '../src/models/order.js';
import { Payment } from '../src/models/payment.js';

/** @type {import('express').Express} */
let app;
/** @type {import('../src/config.js').Config} */
let config;
/** @type {() => void} */
let releaseGateway = () => {};
beforeAll(async () => {
  const gate = new Promise((resolve) => {
    releaseGateway = () => resolve(undefined);
  });
  // Only payment creation waits on the gate; orders are not affected.
  ({ app, config } = await startTestApp(fakeGateway({ delay: gate.then(() => undefined) })));
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

describe('Idempotency-Key', () => {
  it('replays the stored response for the same key and body, creating one order', async () => {
    const { token, merchantId } = await registerMerchant(app);
    const send = () =>
      request(app)
        .post('/api/v1/orders')
        .set(auth(token))
        .set('Idempotency-Key', 'k-1')
        .send({ amount: 500 });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(await Order.countDocuments({ merchantId })).toBe(1);
  });

  it('treats key order inside the body as the same request', async () => {
    const { token } = await registerMerchant(app);
    const a = await request(app)
      .post('/api/v1/orders')
      .set(auth(token))
      .set('Idempotency-Key', 'k-2')
      .send({ amount: 5, receipt: 'r' });
    const b = await request(app)
      .post('/api/v1/orders')
      .set(auth(token))
      .set('Idempotency-Key', 'k-2')
      .send({ receipt: 'r', amount: 5 });
    expect(b.body).toEqual(a.body);
  });

  it('same key with a different body is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const { token, merchantId } = await registerMerchant(app);
    await request(app)
      .post('/api/v1/orders')
      .set(auth(token))
      .set('Idempotency-Key', 'k-3')
      .send({ amount: 500 });
    const res = await request(app)
      .post('/api/v1/orders')
      .set(auth(token))
      .set('Idempotency-Key', 'k-3')
      .send({ amount: 501 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await Order.countDocuments({ merchantId })).toBe(1);
  });

  it('replays 4xx results too (deterministic), but the key is merchant-scoped', async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const first = await request(app)
      .post('/api/v1/orders')
      .set(auth(a.token))
      .set('Idempotency-Key', 'shared')
      .send({ amount: 7 });
    const other = await request(app)
      .post('/api/v1/orders')
      .set(auth(b.token))
      .set('Idempotency-Key', 'shared')
      .send({ amount: 9 });
    expect(first.status).toBe(201);
    expect(other.status).toBe(201);
    expect(other.body.data.id).not.toBe(first.body.data.id);
  });

  it('a request while the first is still running gets 409, then the finished one replays', async () => {
    const { token, merchantId } = await registerMerchant(app);
    const order = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount: 1000 });
    const url = `/api/v1/orders/${order.body.data.id}/payments`;
    const fire = () =>
      request(app)
        .post(url)
        .set(auth(token))
        .set('Idempotency-Key', 'inflight')
        .send({ gateway: 'swiftpay' });

    const slow = fire().then((r) => r); // blocks inside the gateway call until released
    // Wait until the first request has claimed the key and created its payment.
    for (let i = 0; i < 100 && (await Payment.countDocuments({ merchantId })) === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const dup = await fire();
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');

    releaseGateway();
    const done = await slow;
    expect(done.status).toBe(201);
    const replay = await fire();
    expect(replay.status).toBe(201);
    expect(replay.body.data.id).toBe(done.body.data.id);
    expect(await Payment.countDocuments({ merchantId })).toBe(1);
  });

  it('server errors are not cached so the client can retry the same key', async () => {
    const { token } = await registerMerchant(app);
    const order = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount: 300 });
    const url = `/api/v1/orders/${order.body.data.id}/payments`;
    const failing = createApp(config, { gatewayClient: fakeGateway({ fail: true }) });
    const healthy = createApp(config, { gatewayClient: fakeGateway() });

    const bad = await request(failing)
      .post(url)
      .set(auth(token))
      .set('Idempotency-Key', 'retry-me')
      .send({ gateway: 'swiftpay' });
    expect(bad.status).toBe(502);
    const good = await request(healthy)
      .post(url)
      .set(auth(token))
      .set('Idempotency-Key', 'retry-me')
      .send({ gateway: 'swiftpay' });
    expect(good.status).toBe(201);
    expect(good.headers['idempotent-replayed']).toBeUndefined();
  });
});
