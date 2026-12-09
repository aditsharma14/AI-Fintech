// AI integration: contract with the scoring service (stubbed HTTP), 2s timeout fallback, never blocks a payment.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { createAiClient, FALLBACK } from '../src/lib/aiClient.js';
import { scorePayments } from '../src/workers/riskScorer.js';
import { Payment } from '../src/models/payment.js';

const cfg = { AI_URL: 'http://ai.test', AI_INTERNAL_TOKEN: 'tok', AI_TIMEOUT_MS: 50 };
const jsonResponse = (/** @type {unknown} */ body, status = 200) =>
  new Response(JSON.stringify(body), { status });
const input = {
  amount: 49900,
  currency: 'INR',
  gateway: 'swiftpay',
  hourOfDay: 3,
  attemptsLastHour: 2,
};

describe('createAiClient', () => {
  it('sends the internal token and returns the scored result', async () => {
    /** @type {{ url: string, init: RequestInit | undefined }[]} */
    const calls = [];
    const fetchImpl = /** @type {typeof fetch} */ (
      async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          riskScore: 0.91,
          decision: 'block',
          topReasons: ['large amount'],
          modelVersion: 'v1',
        });
      }
    );
    const result = await createAiClient(cfg, fetchImpl).score(input);
    expect(result).toEqual({
      riskScore: 0.91,
      decision: 'block',
      topReasons: ['large amount'],
      modelVersion: 'v1',
    });
    expect(calls[0].url).toBe('http://ai.test/score');
    expect(new Headers(calls[0].init?.headers).get('x-internal-token')).toBe('tok');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual(input);
  });

  it.each([
    ['server error', async () => jsonResponse({}, 500)],
    ['unauthorized', async () => jsonResponse({}, 401)],
    ['malformed body', async () => jsonResponse({ nope: true })],
    [
      'unknown decision',
      async () => jsonResponse({ riskScore: 0.1, decision: 'approve', topReasons: [] }),
    ],
    [
      'connection refused',
      async () => {
        throw new Error('ECONNREFUSED');
      },
    ],
    ['invalid JSON', async () => new Response('<html>', { status: 200 })],
  ])('falls back to review on %s', async (_name, impl) => {
    expect(await createAiClient(cfg, /** @type {typeof fetch} */ (impl)).score(input)).toEqual(
      FALLBACK,
    );
  });

  it('gives up after the timeout instead of hanging the payment', async () => {
    const slow = /** @type {typeof fetch} */ (
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        )
    );
    const started = Date.now();
    expect(await createAiClient(cfg, slow).score(input)).toEqual(FALLBACK);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('is a no-op fallback when no AI_URL is configured', async () => {
    const r = await createAiClient(
      { ...cfg, AI_URL: undefined },
      /** @type {typeof fetch} */ (
        async () => {
          throw new Error('must not be called');
        }
      ),
    ).score(input);
    expect(r.decision).toBe('review');
  });
});

const FALLBACK_CLIENT = { score: async () => FALLBACK };

describe('AI scoring runs after payment creation (off the hot path)', () => {
  /** @type {import('../src/config.js').Config} */
  let config;
  beforeAll(async () => {
    ({ config } = await startTestApp());
  });
  afterAll(stopTestApp);

  const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
  /** @param {import('../src/lib/aiClient.js').AiClient} aiClient */
  async function pay(aiClient) {
    const a = createApp(config, { gatewayClient: fakeGateway(), aiClient });
    const m = await registerMerchant(a);
    const order = await request(a).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
    const res = await request(a)
      .post(`/api/v1/orders/${order.body.data.id}/payments`)
      .set(auth(m.token))
      .send({ gateway: 'swiftpay' });
    // Scoring is a worker job, not part of the request: run one pass for this merchant.
    await scorePayments({ aiClient, merchantId: m.merchantId });
    return { res, token: m.token, app: a, merchantId: m.merchantId };
  }

  it('payment creation does not wait for the AI: a slow scorer adds no latency', async () => {
    const a = createApp(config, {
      gatewayClient: fakeGateway(),
      aiClient: { score: () => new Promise((r) => setTimeout(() => r(FALLBACK), 2500)) },
    });
    const m = await registerMerchant(a);
    const order = await request(a).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
    const started = Date.now();
    const res = await request(a)
      .post(`/api/v1/orders/${order.body.data.id}/payments`)
      .set(auth(m.token))
      .send({ gateway: 'swiftpay' });
    expect(res.status).toBe(201);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(res.body.data.riskDecision).toBeNull(); // not scored yet
  });

  it('scoring is applied once: a second pass does not re-score', async () => {
    let calls = 0;
    const aiClient = {
      score: async () => (
        calls++,
        { riskScore: 0.2, decision: /** @type {const} */ ('allow'), topReasons: [] }
      ),
    };
    const { merchantId } = await pay(aiClient);
    await scorePayments({ aiClient, merchantId });
    expect(calls).toBe(1);
  });

  it('stores the score and shows it on the payment detail', async () => {
    const {
      res,
      token,
      app: a,
    } = await pay({
      score: async () => ({
        riskScore: 0.42,
        decision: 'review',
        topReasons: ['elevated payment velocity'],
        modelVersion: 'merchant_v1.xgboost.abc12345',
      }),
    });
    expect(res.status).toBe(201);
    const detail = await request(a).get(`/api/v1/payments/${res.body.data.id}`).set(auth(token));
    expect(detail.body.data).toMatchObject({
      riskScore: 0.42,
      riskDecision: 'review',
      riskReasons: ['elevated payment velocity'],
      riskModelVersion: 'merchant_v1.xgboost.abc12345',
    });
  });

  it('a "block" decision does NOT block the payment: the AI only scores', async () => {
    const { res } = await pay({
      score: async () => ({ riskScore: 0.99, decision: 'block', topReasons: ['x'] }),
    });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
    expect((await Payment.findById(res.body.data.id))?.riskDecision).toBe('block');
  });

  it('AI down: payment continues with decision review and no score', async () => {
    const { res } = await pay(createAiClient({ ...cfg, AI_URL: 'http://127.0.0.1:1' }));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
    const p = await Payment.findById(res.body.data.id);
    expect([p?.riskDecision, p?.riskScore, p?.riskReasons?.[0]]).toEqual([
      'review',
      undefined,
      'ai_unavailable',
    ]);
  });

  it('counts recent payments of the merchant as velocity input', async () => {
    /** @type {number[]} */
    const seen = [];
    const aiClient = {
      score: async (/** @type {{attemptsLastHour: number}} */ i) => (
        seen.push(i.attemptsLastHour),
        { riskScore: 0.1, decision: /** @type {const} */ ('allow'), topReasons: [] }
      ),
    };
    const a = createApp(config, { gatewayClient: fakeGateway(), aiClient: FALLBACK_CLIENT });
    const m = await registerMerchant(a);
    for (let i = 0; i < 3; i++) {
      const order = await request(a)
        .post('/api/v1/orders')
        .set(auth(m.token))
        .send({ amount: 1000 });
      await request(a)
        .post(`/api/v1/orders/${order.body.data.id}/payments`)
        .set(auth(m.token))
        .send({ gateway: 'swiftpay' });
    }
    await scorePayments({ aiClient, merchantId: m.merchantId });
    expect(seen).toEqual([1, 2, 3]); // payments in the hour up to and including the one being scored
  });
});
