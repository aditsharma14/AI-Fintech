// Chargeback evidence packs (A4): merchant-scoped bundle, citations re-validated, operator edits, export only of a non-empty draft.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { User } from '../src/models/user.js';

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

/** An app whose AI service answers with `respond(body)`; also returns the bodies it was sent. */
function appWithAi(/** @type {(body: any) => unknown} */ respond) {
  /** @type {any[]} */
  const sent = [];
  const fetchImpl = /** @type {typeof fetch} */ (
    async (_u, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      const out = respond(body);
      return out === null ? json({}, 500) : json(out);
    }
  );
  return {
    app: createApp(config, {
      gatewayClient: fakeGateway(),
      aiClient: createAiClient(cfg, fetchImpl),
    }),
    sent,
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

/** The AI's answer: one grounded claim, one citing an id that is not in the bundle, one citing nothing. */
const draftFor = (/** @type {any} */ body) => {
  const pid = body.bundle.payment.id;
  return {
    reason: body.reason,
    claims: [
      { text: `Payment ${pid} exists.`, cites: [pid] },
      { text: 'Invented claim.', cites: ['f'.repeat(24)] },
      { text: 'Uncited claim.', cites: [] },
    ],
    dropped: 0,
    facts: [
      { id: pid, kind: 'payment', text: `Payment ${pid} of INR 70.00 is created.` },
      { id: 'f'.repeat(24), kind: 'ledger', text: 'Not in the bundle.' },
    ],
  };
};

describe('evidence packs', () => {
  it('sends a merchant-scoped bundle, drops claims that cite unknown ids, and stores a draft', async () => {
    const { app, sent } = appWithAi(draftFor);
    const { m, paymentId } = await merchantWithPayment(app);
    const res = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(m.token))
      .send({ paymentId, reason: 'product_not_received' });
    expect(res.status).toBe(201);
    expect(sent[0].reason).toBe('product_not_received');
    expect(sent[0].bundle.payment.id).toBe(paymentId);
    const pack = res.body.data;
    expect(pack.status).toBe('draft');
    expect(pack.claims.map((/** @type {any} */ c) => c.cites)).toEqual([[paymentId]]);
    expect(pack.dropped).toBe(2);
    expect(pack.facts.map((/** @type {any} */ f) => f.id)).toEqual([paymentId]); // the unknown fact is gone too
    const again = await request(app).get(`/api/v1/evidence-packs/${pack.id}`).set(auth(m.token));
    expect(again.body.data.claims).toHaveLength(1);
  });

  it('never exposes another merchant payment or pack', async () => {
    const { app } = appWithAi(draftFor);
    const a = await merchantWithPayment(app);
    const b = await registerMerchant(app);
    const stolen = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(b.token))
      .send({ paymentId: a.paymentId, reason: 'general' });
    expect(stolen.status).toBe(404);
    const mine = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(a.m.token))
      .send({ paymentId: a.paymentId, reason: 'general' });
    const id = mine.body.data.id;
    for (const r of [
      request(app).get(`/api/v1/evidence-packs/${id}`).set(auth(b.token)),
      request(app).patch(`/api/v1/evidence-packs/${id}`).set(auth(b.token)).send({ claims: [] }),
      request(app).post(`/api/v1/evidence-packs/${id}/export`).set(auth(b.token)),
    ])
      expect((await r).status).toBe(404);
  });

  it('lets the operator edit text and drop claims, but only citing facts of the pack', async () => {
    const { app } = appWithAi(draftFor);
    const { m, paymentId } = await merchantWithPayment(app);
    const { body } = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(m.token))
      .send({ paymentId, reason: 'general' });
    const id = body.data.id;
    const patch = (/** @type {unknown} */ claims) =>
      request(app).patch(`/api/v1/evidence-packs/${id}`).set(auth(m.token)).send({ claims });
    expect((await patch([{ text: 'Edited.', cites: ['f'.repeat(24)] }])).status).toBe(400);
    expect((await patch([{ text: 'Edited.', cites: [] }])).status).toBe(400);
    const ok = await patch([{ text: 'Edited by the operator.', cites: [paymentId] }]);
    expect(ok.status).toBe(200);
    expect(ok.body.data.claims[0].text).toBe('Edited by the operator.');
    expect(ok.body.data.edited).toBe(true);
  });

  it('exports markdown with the cited facts, once; an exported pack is frozen; empty packs do not export', async () => {
    const { app } = appWithAi(draftFor);
    const { m, paymentId } = await merchantWithPayment(app);
    const { body } = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(m.token))
      .send({ paymentId, reason: 'general' });
    const id = body.data.id;
    await request(app)
      .patch(`/api/v1/evidence-packs/${id}`)
      .set(auth(m.token))
      .send({ claims: [] });
    expect(
      (await request(app).post(`/api/v1/evidence-packs/${id}/export`).set(auth(m.token))).status,
    ).toBe(400);
    await request(app)
      .patch(`/api/v1/evidence-packs/${id}`)
      .set(auth(m.token))
      .send({ claims: [{ text: `Payment ${paymentId} exists.`, cites: [paymentId] }] });
    const ex = await request(app).post(`/api/v1/evidence-packs/${id}/export`).set(auth(m.token));
    expect(ex.status).toBe(200);
    expect(ex.body.data.status).toBe('exported');
    expect(ex.body.data.markdown).toContain(`Payment ${paymentId} exists. [${paymentId}]`);
    expect(ex.body.data.markdown).toContain('INR 70.00');
    const late = await request(app)
      .patch(`/api/v1/evidence-packs/${id}`)
      .set(auth(m.token))
      .send({ claims: [] });
    expect(late.status).toBe(409);
  });

  it('is unavailable (503) when the AI service fails, and viewers cannot draft, edit or export', async () => {
    const down = appWithAi(() => null);
    const { m, paymentId } = await merchantWithPayment(down.app);
    const res = await request(down.app)
      .post('/api/v1/evidence-packs')
      .set(auth(m.token))
      .send({ paymentId, reason: 'general' });
    expect(res.status).toBe(503);

    const { app } = appWithAi(draftFor);
    const own = await merchantWithPayment(app);
    const made = await request(app)
      .post('/api/v1/evidence-packs')
      .set(auth(own.m.token))
      .send({ paymentId: own.paymentId, reason: 'general' });
    const email = `viewer-${Date.now()}@example.com`;
    await User.create({
      merchantId: own.m.merchantId,
      email,
      passwordHash: await bcrypt.hash('correct-horse-1', 4),
      role: 'viewer',
    });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'correct-horse-1' });
    const v = auth(login.body.data.accessToken);
    expect(
      (
        await request(app)
          .post('/api/v1/evidence-packs')
          .set(v)
          .send({ paymentId: own.paymentId, reason: 'general' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/evidence-packs/${made.body.data.id}`)
          .set(v)
          .send({ claims: [] })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).post(`/api/v1/evidence-packs/${made.body.data.id}/export`).set(v)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/v1/evidence-packs/${made.body.data.id}`).set(v)).status,
    ).toBe(200);
  });
});
