// Ops Copilot proxy: Express re-validates the AI answer, drops uncited or foreign-cited sentences, and degrades to 503 when the AI is down.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { fakeGateway } from './helpers/fakeGateway.js';

const cfg = { AI_URL: 'http://ai.test', AI_INTERNAL_TOKEN: 'tok', AI_TIMEOUT_MS: 50 };
const json = (/** @type {unknown} */ body, status = 200) =>
  new Response(JSON.stringify(body), { status });
const ask = (/** @type {import('../src/lib/aiClient.js').AiClient} */ c, /** @type {string} */ q) =>
  /** @type {NonNullable<typeof c.copilotAsk>} */ (c.copilotAsk)(q);
const good = {
  question: 'q',
  retrieved: ['runbook#stuck-refunds', 'decisions#d5'],
  answerable: true,
  answer: 'x',
  dropped: 0,
  sentences: [
    { text: 'Real.', cites: ['runbook#stuck-refunds'] },
    { text: 'Invented.', cites: ['decisions#d999'] },
    { text: 'Uncited.', cites: [] },
  ],
};

describe('createAiClient.copilotAsk', () => {
  it('sends the token and the question only, and drops sentences that cite chunks that were not retrieved', async () => {
    /** @type {RequestInit | undefined} */
    let sent;
    const f = /** @type {typeof fetch} */ (async (_u, init) => ((sent = init), json(good)));
    const out = await ask(createAiClient(cfg, f), 'why stuck?');
    expect(JSON.parse(String(sent?.body))).toEqual({ question: 'why stuck?' });
    const headers = /** @type {Record<string, string>} */ (sent?.headers ?? {});
    expect(headers['x-internal-token']).toBe('tok');
    expect(out?.sentences).toEqual([{ text: 'Real.', cites: ['runbook#stuck-refunds'] }]);
    expect(out?.answer).toBe('Real.');
    expect(out?.dropped).toBe(2);
  });

  it('turns an answer with no valid sentence into a refusal', async () => {
    const bad = { ...good, sentences: [{ text: 'Invented.', cites: ['nope'] }] };
    const out = await ask(
      createAiClient(cfg, /** @type {typeof fetch} */ (async () => json(bad))),
      'q',
    );
    expect(out?.answerable).toBe(false);
    expect(out?.sentences).toEqual([]);
  });

  it('returns null for malformed bodies, errors and timeouts', async () => {
    for (const f of [
      async () => json({ nope: 1 }),
      async () => json({}, 500),
      async () => {
        throw new Error('down');
      },
    ])
      expect(await ask(createAiClient(cfg, /** @type {typeof fetch} */ (f)), 'q')).toBeNull();
  });
});

describe('POST /api/v1/copilot/ask', () => {
  /** @type {import('../src/config.js').Config} */
  let config;
  beforeAll(async () => {
    ({ config } = await startTestApp());
  });
  afterAll(stopTestApp);

  const appWith = (
    /** @type {NonNullable<import('../src/lib/aiClient.js').AiClient['copilotAsk']>} */ copilotAsk,
  ) =>
    createApp(config, {
      gatewayClient: fakeGateway(),
      aiClient: { score: async () => /** @type {any} */ (null), copilotAsk },
    });

  it('requires authentication and a sane question', async () => {
    const a = appWith(async () => null);
    expect(
      (await request(a).post('/api/v1/copilot/ask').send({ question: 'hello there' })).status,
    ).toBe(401);
    const m = await registerMerchant(a);
    const r = await request(a)
      .post('/api/v1/copilot/ask')
      .set('Authorization', `Bearer ${m.token}`)
      .send({ question: 'x' });
    expect(r.status).toBe(400);
  });

  it('returns the validated answer', async () => {
    const a = appWith(async () => ({
      ...good,
      sentences: [good.sentences[0]],
      answer: 'Real.',
      dropped: 2,
    }));
    const m = await registerMerchant(a);
    const r = await request(a)
      .post('/api/v1/copilot/ask')
      .set('Authorization', `Bearer ${m.token}`)
      .send({ question: 'why is my refund stuck?' });
    expect(r.status).toBe(200);
    expect(r.body.data.sentences[0].cites).toEqual(['runbook#stuck-refunds']);
  });

  it('is 503 when the AI service cannot answer', async () => {
    const a = appWith(async () => null);
    const m = await registerMerchant(a);
    const r = await request(a)
      .post('/api/v1/copilot/ask')
      .set('Authorization', `Bearer ${m.token}`)
      .send({ question: 'why is my refund stuck?' });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('COPILOT_UNAVAILABLE');
  });
});
