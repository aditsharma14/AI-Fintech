// Writes that return a secret accept an Idempotency-Key but never store the secret: a replay is refused, not served (D73).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { IdempotencyKey } from '../src/models/idempotencyKey.js';
import { ApiKey } from '../src/models/apiKey.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

describe('API key creation with an Idempotency-Key', () => {
  it('creates once, shows the secret once, refuses the replay, and the secret is nowhere in the idempotency store', async () => {
    const m = await registerMerchant(app);
    const send = () =>
      request(app)
        .post('/api/v1/api-keys')
        .set(bearer(m.token))
        .set('Idempotency-Key', 'secret-1')
        .send({ name: 'ci' });
    const first = await send();
    expect(first.status).toBe(201);
    const secret = first.body.data.secret;
    expect(secret).toMatch(/\S{20,}/);

    const again = await send();
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('IDEMPOTENT_REPLAY_SECRET_NOT_STORED');
    expect(JSON.stringify(again.body)).not.toContain(secret);
    expect(await ApiKey.countDocuments({ merchantId: m.merchantId })).toBe(1);

    const stored = await IdempotencyKey.find({ merchantId: m.merchantId }).lean();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(secret);
  });

  it('the same key with a different body is still 422, and no key works without the header (accepted, not required)', async () => {
    const m = await registerMerchant(app);
    const post = (/** @type {object} */ body, /** @type {string} */ k = '') => {
      const r = request(app).post('/api/v1/api-keys').set(bearer(m.token));
      return (k ? r.set('Idempotency-Key', k) : r).send(body);
    };
    expect((await post({ name: 'a' }, 'k-422')).status).toBe(201);
    expect((await post({ name: 'b' }, 'k-422')).status).toBe(422);
    expect((await post({ name: 'c' })).status).toBe(201);
  });
});

describe('webhook endpoint secret', () => {
  it('a rotation sent twice with one key rotates once and never stores the new secret', async () => {
    const m = await registerMerchant(app);
    const put = () =>
      request(app)
        .put('/api/v1/webhook-endpoint')
        .set(bearer(m.token))
        .set('Idempotency-Key', 'wh-1')
        .send({ url: 'https://example.com/hook' });
    const first = await put();
    expect(first.status).toBe(200);
    const secret = first.body.data.secret;
    expect(secret).toBeTruthy();
    const again = await put();
    expect(again.status).toBe(409);
    expect(
      JSON.stringify(await IdempotencyKey.find({ merchantId: m.merchantId }).lean()),
    ).not.toContain(secret);
  });
});
