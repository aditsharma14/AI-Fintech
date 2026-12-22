// Mongo-backed rate limiting: login per (email, IP) and per IP, register per IP, webhooks per gateway; 429 + Retry-After.
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { event, SECRETS } from './helpers/webhooks.js';
import { signHeader } from '../src/lib/webhookSignature.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());
// Fixed windows are aligned to the clock, so a run that straddled a window boundary would reset its counters
// mid-test. Pin time to the middle of an hour (inside every window used here) so the tests do not depend on when they run.
beforeEach(() => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now - (now % 3_600_000) + 1_800_000 + 1_000);
});

/** @param {Record<string, string>} limits */
const appWith = (limits) =>
  createApp(loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', ...limits }), {
    gatewayClient: fakeGateway(),
  });

let n = 0;
const email = () => `rl-${Date.now()}-${n++}@example.com`;
const login = (
  /** @type {import('express').Express} */ app,
  /** @type {string} */ e,
  ip = '1.1.1.1',
) =>
  request(app)
    .post('/api/v1/auth/login')
    .set('X-Forwarded-For', ip)
    .send({ email: e, password: 'wrong-password' });

describe('login', () => {
  it('blocks the 4th attempt for the same (email, IP) with 429 and Retry-After, but not another email', async () => {
    const app = appWith({ RL_LOGIN_EMAIL_IP_LIMIT: '3', TRUST_PROXY: '1' });
    const e = email();
    for (let i = 0; i < 3; i++) expect((await login(app, e)).status).toBe(401);
    const blocked = await login(app, e);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login(app, email())).status).toBe(401);
    expect((await login(app, e, '2.2.2.2')).status).toBe(401); // same email from another IP has its own counter
  });

  it('limits per IP across different emails', async () => {
    const app = appWith({ RL_LOGIN_IP_LIMIT: '4', TRUST_PROXY: '1' });
    for (let i = 0; i < 4; i++) expect((await login(app, email(), '3.3.3.3')).status).toBe(401);
    expect((await login(app, email(), '3.3.3.3')).status).toBe(429);
    expect((await login(app, email(), '4.4.4.4')).status).toBe(401);
  });

  it('the window resets: allowed again after it passes', async () => {
    const app = appWith({
      RL_LOGIN_EMAIL_IP_LIMIT: '1',
      RL_LOGIN_WINDOW_SECONDS: '60',
      TRUST_PROXY: '1',
    });
    const e = email();
    expect((await login(app, e)).status).toBe(401);
    expect((await login(app, e)).status).toBe(429);
    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 61_000);
    expect((await login(app, e)).status).toBe(401);
  });

  it('concurrent attempts are counted exactly: 20 parallel with limit 5 -> 5 pass, 15 are 429', async () => {
    const app = appWith({ RL_LOGIN_EMAIL_IP_LIMIT: '5', TRUST_PROXY: '1' });
    const e = email();
    const codes = (await Promise.all(Array.from({ length: 20 }, () => login(app, e)))).map(
      (r) => r.status,
    );
    expect(codes.filter((c) => c === 401)).toHaveLength(5);
    expect(codes.filter((c) => c === 429)).toHaveLength(15);
  });

  it('without TRUST_PROXY a spoofed X-Forwarded-For does not get a fresh counter', async () => {
    const app = appWith({ RL_LOGIN_EMAIL_IP_LIMIT: '2' });
    const e = email();
    await login(app, e, '5.5.5.1');
    await login(app, e, '5.5.5.2');
    expect((await login(app, e, '5.5.5.3')).status).toBe(429);
  });
});

describe('register', () => {
  it('limits per IP', async () => {
    const app = appWith({ RL_REGISTER_IP_LIMIT: '2', TRUST_PROXY: '1' });
    const reg = () =>
      request(app)
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '6.6.6.6')
        .send({ merchantName: 'M', email: email(), password: 'correct-horse-1' });
    expect((await reg()).status).toBe(201);
    expect((await reg()).status).toBe(201);
    const blocked = await reg();
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });
});

describe('webhooks', () => {
  it('limits per gateway, independent of the signature, and does not affect other gateways', async () => {
    const app = appWith({ RL_WEBHOOK_GATEWAY_LIMIT: '2' });
    const send = (/** @type {string} */ gateway) => {
      const body = JSON.stringify(event('payment.captured', { gatewayPaymentId: 'x', amount: 1 }));
      return request(app)
        .post(`/api/v1/webhooks/${gateway}`)
        .set('content-type', 'application/json')
        .set('x-aegis-signature', signHeader(SECRETS[/** @type {'swiftpay'} */ (gateway)], body))
        .send(body);
    };
    expect((await send('swiftpay')).status).toBe(200);
    expect((await send('swiftpay')).status).toBe(200);
    const blocked = await send('swiftpay');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await send('flakypay')).status).toBe(200);
  });
});

describe('authenticated API (per merchant, D73)', () => {
  const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

  it('the 4th call in a window is 429 with Retry-After for that merchant only; another merchant is unaffected', async () => {
    const app = appWith({ RL_API_MERCHANT_LIMIT: '3' });
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    for (let i = 0; i < 3; i++)
      expect((await request(app).get('/api/v1/payments').set(bearer(a.token))).status).toBe(200);
    const blocked = await request(app).get('/api/v1/payments').set(bearer(a.token));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await request(app).get('/api/v1/payments').set(bearer(b.token))).status).toBe(200);
  });

  it('API keys and users of one merchant share one bucket', async () => {
    const app = appWith({ RL_API_MERCHANT_LIMIT: '4' });
    const m = await registerMerchant(app);
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set(bearer(m.token))
      .send({ name: 'k', scopes: ['payments:read'] }); // 1
    const key = created.body.data.secret;
    expect((await request(app).get('/api/v1/payments').set('x-api-key', key)).status).toBe(200); // 2
    expect((await request(app).get('/api/v1/payments').set(bearer(m.token))).status).toBe(200); // 3
    expect((await request(app).get('/api/v1/payments').set('x-api-key', key)).status).toBe(200); // 4
    expect((await request(app).get('/api/v1/payments').set(bearer(m.token))).status).toBe(429);
    expect((await request(app).get('/api/v1/payments').set('x-api-key', key)).status).toBe(429);
  });

  it('a rejected credential never consumes a merchant bucket, and refresh is limited per IP', async () => {
    const app = appWith({ RL_API_MERCHANT_LIMIT: '1', RL_SESSION_IP_LIMIT: '2', TRUST_PROXY: '1' });
    expect((await request(app).get('/api/v1/payments').set('x-api-key', 'bogus')).status).toBe(401);
    expect((await request(app).get('/api/v1/payments').set('x-api-key', 'bogus')).status).toBe(401);
    const post = () => request(app).post('/api/v1/auth/refresh').set('X-Forwarded-For', '9.9.9.9');
    expect((await post()).status).toBe(401);
    expect((await post()).status).toBe(401);
    expect((await post()).status).toBe(429);
  });
});
