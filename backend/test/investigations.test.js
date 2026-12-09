// Agent investigations: the bundle is merchant-scoped, the AI's citations and proposals are re-validated, a proposal needs a human and executes nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { Payment } from '../src/models/payment.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';

const cfg = { AI_URL: 'http://ai.test', AI_INTERNAL_TOKEN: 'tok', AI_TIMEOUT_MS: 500 };
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
const json = (/** @type {unknown} */ b, status = 200) =>
  new Response(JSON.stringify(b), { status });

/** @type {import('../src/config.js').Config} */
let config;
beforeAll(async () => {
  ({ config } = await startTestApp());
});
afterAll(stopTestApp);

/** An app whose AI service is `respond(bundle)`; also returns the bundles it was sent. */
function appWithAi(/** @type {(bundle: any) => unknown} */ respond, gw = fakeGateway()) {
  /** @type {any[]} */
  const sent = [];
  const fetchImpl = /** @type {typeof fetch} */ (
    async (_u, init) => {
      const bundle = JSON.parse(String(init?.body)).bundle;
      sent.push(bundle);
      const out = respond(bundle);
      return out === null ? json({}, 500) : json(out);
    }
  );
  return {
    app: createApp(config, { gatewayClient: gw, aiClient: createAiClient(cfg, fetchImpl) }),
    sent,
    gw,
  };
}

async function merchantWithPayment(/** @type {import('express').Express} */ app) {
  const m = await registerMerchant(app);
  const order = await request(app).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
  const pay = await request(app)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(m.token))
    .send({ gateway: 'swiftpay' });
  return { m, paymentId: /** @type {string} */ (pay.body.data.id) };
}

const report = (/** @type {any} */ over = {}) => ({
  report: {
    rootCause: 'awaiting_gateway_confirmation',
    summary: 'silent gateway',
    evidence: [],
    proposal: { action: 'escalate_to_gateway', targetId: null, reason: 'ask the gateway' },
    ...over,
  },
  trace: [{ tool: 'get_payment', valid: true }],
  steps: 2,
});

describe('POST /api/v1/investigations', () => {
  it("sends the AI only this merchant's data, with no raw webhook bodies", async () => {
    const { app, sent } = appWithAi((b) => report({ evidence: [b.payment.id] }));
    const a = await merchantWithPayment(app);
    const other = await merchantWithPayment(app);
    await OutboxEvent.create({
      merchantId: other.m.merchantId,
      type: 'payment.captured',
      aggregateId: other.paymentId,
      payload: { secret: 'x' },
    });
    const res = await request(app)
      .post('/api/v1/investigations')
      .set(auth(a.m.token))
      .send({ subjectType: 'payment', subjectId: a.paymentId });
    expect(res.status).toBe(201);
    const text = JSON.stringify(sent[0]);
    expect(text).not.toContain(other.paymentId);
    expect(sent[0].payment.id).toBe(a.paymentId);
    expect(text).not.toContain('rawBody');
    expect(res.body.data.status).toBe('proposed');
  });

  it("cannot investigate another merchant's payment", async () => {
    const { app, sent } = appWithAi(() => report());
    const a = await merchantWithPayment(app);
    const other = await registerMerchant(app);
    const res = await request(app)
      .post('/api/v1/investigations')
      .set(auth(other.token))
      .send({ subjectType: 'payment', subjectId: a.paymentId });
    expect(res.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it('strips evidence and targets that are not in the bundle, and demotes an ungrounded diagnosis', async () => {
    const { app } = appWithAi(() =>
      report({
        evidence: ['ffffffffffffffffffffffff'],
        proposal: {
          action: 'retry_outbox_delivery',
          targetId: 'ffffffffffffffffffffffff',
          reason: 'x',
        },
      }),
    );
    const a = await merchantWithPayment(app);
    const res = await request(app)
      .post('/api/v1/investigations')
      .set(auth(a.m.token))
      .send({ subjectType: 'payment', subjectId: a.paymentId });
    expect(res.status).toBe(201);
    expect(res.body.data.evidence).toEqual([]);
    expect(res.body.data.rootCause).toBe('inconclusive');
    expect(res.body.data.proposal.action).toBe('none');
    expect(res.body.data.status).toBe('none');
  });

  it('is 503 when the AI service is down and rejects malformed AI output', async () => {
    const a1 = appWithAi(() => null);
    const p1 = await merchantWithPayment(a1.app);
    expect(
      (
        await request(a1.app)
          .post('/api/v1/investigations')
          .set(auth(p1.m.token))
          .send({ subjectType: 'payment', subjectId: p1.paymentId })
      ).status,
    ).toBe(503);
    const a2 = appWithAi(() => ({ report: { rootCause: 'aliens' }, trace: [], steps: 1 }));
    const p2 = await merchantWithPayment(a2.app);
    expect(
      (
        await request(a2.app)
          .post('/api/v1/investigations')
          .set(auth(p2.m.token))
          .send({ subjectType: 'payment', subjectId: p2.paymentId })
      ).status,
    ).toBe(503);
  });

  it('validates the body', async () => {
    const { app } = appWithAi(() => report());
    const a = await merchantWithPayment(app);
    expect(
      (
        await request(app)
          .post('/api/v1/investigations')
          .set(auth(a.m.token))
          .send({ subjectType: 'ledger', subjectId: 'x' })
      ).status,
    ).toBe(400);
  });
});

describe('decisions', () => {
  it('records approval once, and approving executes nothing', async () => {
    const gw = fakeGateway();
    const { app } = appWithAi((b) => report({ evidence: [b.payment.id] }), gw);
    const a = await merchantWithPayment(app);
    const before = await Payment.findById(a.paymentId).lean();
    const made = await request(app)
      .post('/api/v1/investigations')
      .set(auth(a.m.token))
      .send({ subjectType: 'payment', subjectId: a.paymentId });
    const id = made.body.data.id;
    const ok = await request(app)
      .post(`/api/v1/investigations/${id}/decision`)
      .set(auth(a.m.token))
      .send({ decision: 'approved', note: 'go' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('approved');
    const again = await request(app)
      .post(`/api/v1/investigations/${id}/decision`)
      .set(auth(a.m.token))
      .send({ decision: 'rejected' });
    expect(again.status).toBe(404);
    const after = await Payment.findById(a.paymentId).lean();
    expect(after?.status).toBe(before?.status);
    expect(after?.version).toBe(before?.version);
  });

  it("another merchant cannot decide on, or see, someone else's investigation", async () => {
    const { app } = appWithAi((b) => report({ evidence: [b.payment.id] }));
    const a = await merchantWithPayment(app);
    const other = await registerMerchant(app);
    const made = await request(app)
      .post('/api/v1/investigations')
      .set(auth(a.m.token))
      .send({ subjectType: 'payment', subjectId: a.paymentId });
    const res = await request(app)
      .post(`/api/v1/investigations/${made.body.data.id}/decision`)
      .set(auth(other.token))
      .send({ decision: 'approved' });
    expect(res.status).toBe(404);
    expect(
      (await request(app).get('/api/v1/investigations').set(auth(other.token))).body.data,
    ).toEqual([]);
    expect(
      (await request(app).get('/api/v1/investigations').set(auth(a.m.token))).body.data,
    ).toHaveLength(1);
  });
});
