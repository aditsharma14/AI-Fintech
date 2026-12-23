// Security headers, explicit CORS allow-list, and body size limits on every route.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const app = () =>
  createApp(
    loadConfig({
      NODE_ENV: 'test',
      CORS_ORIGINS: 'https://dash.example.com,https://admin.example.com',
    }),
    {
      gatewayClient: fakeGateway(),
    },
  );

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);

describe('security headers', () => {
  it.each([
    ['success', '/api/v1/health'],
    ['404', '/api/v1/nope'],
    ['401', '/api/v1/payments'],
  ])('are set on a %s response', async (_n, path) => {
    const res = await request(app()).get(path);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('sends HSTS only in production', async () => {
    expect(
      (await request(app()).get('/api/v1/health')).headers['strict-transport-security'],
    ).toBeUndefined();
    const prod = createApp(
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'x'.repeat(32),
        WEBHOOK_SECRET_SWIFTPAY: 'whsec_prod_a',
        WEBHOOK_SECRET_FLAKYPAY: 'whsec_prod_b',
        WEBHOOK_SECRET_UPISLOW: 'whsec_prod_c',
        AI_INTERNAL_TOKEN: 'k3Jx8v0Qp2mZr7Lw',
        SECRETS_ENCRYPTION_KEY: 'test-encryption-key-not-a-real-secret',
        DEMO_CONSOLE_MAIL: 'true',
      }),
      { gatewayClient: fakeGateway() },
    );
    expect(
      (await request(prod).get('/api/v1/health')).headers['strict-transport-security'],
    ).toContain('max-age=');
  });
});

describe('CORS', () => {
  it('allows a listed origin, with credentials and Vary: Origin', async () => {
    const res = await request(app())
      .get('/api/v1/health')
      .set('Origin', 'https://dash.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://dash.example.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers.vary).toContain('Origin');
  });

  it('gives an unlisted origin no CORS headers (never a wildcard)', async () => {
    const res = await request(app()).get('/api/v1/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('answers a preflight from a listed origin with the allowed methods and headers', async () => {
    const res = await request(app())
      .options('/api/v1/orders')
      .set('Origin', 'https://admin.example.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,idempotency-key');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://admin.example.com');
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('idempotency-key');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });

  it('rejects a preflight from an unlisted origin', async () => {
    const res = await request(app())
      .options('/api/v1/orders')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('defaults to no cross-origin access at all', async () => {
    const bare = createApp(loadConfig({ NODE_ENV: 'test' }), { gatewayClient: fakeGateway() });
    const res = await request(bare).get('/api/v1/health').set('Origin', 'https://dash.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('body limits', () => {
  it('a JSON body over the limit is 413 in the envelope, on any route', async () => {
    const big = { pad: 'x'.repeat(150 * 1024) };
    for (const path of ['/api/v1/auth/login', '/api/v1/orders']) {
      const res = await request(app()).post(path).send(big);
      expect(res.status).toBe(413);
      expect(res.body).toMatchObject({ success: false, error: { code: 'PAYLOAD_TOO_LARGE' } });
    }
  });

  it('a webhook body over its limit is 413', async () => {
    const res = await request(app())
      .post('/api/v1/webhooks/swiftpay')
      .set('content-type', 'application/json')
      .send('{"pad":"' + 'x'.repeat(300 * 1024) + '"}');
    expect(res.status).toBe(413);
  });

  it('malformed JSON is a 400 in the envelope, not a 500', async () => {
    const res = await request(app())
      .post('/api/v1/auth/login')
      .set('content-type', 'application/json')
      .send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });
});
