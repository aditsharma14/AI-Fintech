// S11: one trace id follows a payment from the API request through the stored payment and outbox event, the background
// risk scorer (-> AI service) and the outbox dispatcher (-> merchant webhook). Each hop sends a fresh span id.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { scorePayments } from '../src/workers/riskScorer.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { Payment } from '../src/models/payment.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const PARENT_SPAN = 'b7ad6b7169203331';
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** @param {string | undefined} header */
const parts = (header) => {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(header ?? '');
  return m ? { trace: m[1], span: m[2] } : null;
};

/** Creates a merchant with a webhook endpoint and one payment, sending `traceparent` when given. @param {string | undefined} traceparent */
async function payment(traceparent) {
  const m = await registerMerchant(app);
  await request(app)
    .put('/api/v1/webhook-endpoint')
    .set(auth(m.token))
    .send({ url: 'http://merchant.test/hooks' });
  const order = await request(app).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
  const req = request(app).post(`/api/v1/orders/${order.body.data.id}/payments`).set(auth(m.token));
  if (traceparent) req.set('traceparent', traceparent);
  const res = await req.send({ gateway: 'swiftpay' });
  return { m, id: String(res.body.data.id), responseTrace: String(res.headers['x-trace-id']) };
}

/** Runs the scorer and the dispatcher for one merchant; returns the traceparent each hop carried. @param {{ m: { merchantId: string }, id: string }} p */
async function runWorkers(p) {
  /** @type {Array<string | undefined>} */
  const toAi = [];
  /** @type {Array<string | undefined>} */
  const toMerchant = [];
  const aiFetch = /** @type {typeof fetch} */ (
    async (_url, init) => {
      toAi.push(/** @type {Record<string, string>} */ (init?.headers)?.traceparent);
      return new Response(JSON.stringify({ riskScore: 0.2, decision: 'allow', topReasons: [] }), {
        status: 200,
      });
    }
  );
  const aiClient = createAiClient(
    { AI_URL: 'http://ai.test', AI_INTERNAL_TOKEN: 't', AI_TIMEOUT_MS: 1000 },
    aiFetch,
  );
  await scorePayments({ aiClient, merchantId: p.m.merchantId });
  const own = new Set((await OutboxEvent.find({ aggregateId: p.id })).map((e) => String(e._id)));
  const merchantFetch = /** @type {typeof fetch} */ (
    async (_url, init) => {
      const h = /** @type {Record<string, string>} */ (init?.headers);
      if (own.has(h['x-aegis-event-id'])) toMerchant.push(h.traceparent);
      return new Response('ok', { status: 200 });
    }
  );
  await dispatchOutbox({ fetchImpl: merchantFetch });
  return { toAi, toMerchant };
}

describe('one trace across API, worker, AI and merchant webhook', () => {
  it('continues the caller’s trace id at every hop, with a new span id each time', async () => {
    const p = await payment(`00-${TRACE}-${PARENT_SPAN}-01`);
    expect(p.responseTrace).toBe(TRACE);
    expect((await Payment.findById(p.id))?.traceId).toBe(TRACE);
    const { toAi, toMerchant } = await runWorkers(p);
    expect(toAi).toHaveLength(1);
    expect(toMerchant.length).toBeGreaterThan(0);
    for (const h of [...toAi, ...toMerchant]) {
      const t = parts(h);
      expect(t, `bad traceparent ${h}`).not.toBeNull();
      expect(t?.trace).toBe(TRACE);
      expect(t?.span).not.toBe(PARENT_SPAN);
    }
    const spans = [...toAi, ...toMerchant].map((h) => parts(h)?.span);
    expect(new Set(spans).size).toBe(spans.length);
  });

  it('a request without a traceparent still gets one trace id, the one it returns, shared by every hop', async () => {
    const p = await payment(undefined);
    expect(p.responseTrace).toMatch(/^[0-9a-f]{32}$/);
    const { toAi, toMerchant } = await runWorkers(p);
    for (const h of [...toAi, ...toMerchant]) expect(parts(h)?.trace).toBe(p.responseTrace);
    expect(toAi.length + toMerchant.length).toBeGreaterThan(1);
  });

  it('two requests with different traces do not share one', async () => {
    const a = await payment(`00-${TRACE}-${PARENT_SPAN}-01`);
    const b = await payment(`00-11111111111111111111111111111111-${PARENT_SPAN}-01`);
    const [ra, rb] = [await runWorkers(a), await runWorkers(b)];
    for (const h of [...ra.toAi, ...ra.toMerchant]) expect(parts(h)?.trace).toBe(TRACE);
    for (const h of [...rb.toAi, ...rb.toMerchant])
      expect(parts(h)?.trace).toBe('11111111111111111111111111111111');
  });
});
