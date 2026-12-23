// The AI is advisory (D83): whatever it returns, is wrong about, or is made to say, no money moves, no status changes and no other tenant's data leaks.
// Also pins exactly what each AI call sends, so the data-flow document cannot drift from the code.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import * as ledger from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { scorePayments } from '../src/workers/riskScorer.js';

const cfg = { AI_URL: 'http://ai.test', AI_INTERNAL_TOKEN: 'tok', AI_TIMEOUT_MS: 500 };
const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** @typedef {'honest' | 'down' | 'http500' | 'garbage' | 'wrong-shape' | 'hostile'} Mode */
/** @type {Mode} */
let mode = 'honest';
/** @type {Array<{ path: string, body: any }>} */
let sent = [];
/** ids of the OTHER tenant, which a hostile AI tries to cite or target */
let foreign = { paymentId: '', refundId: '' };

/** The ways a service can be broken rather than hostile. @returns {Response | null} */
function broken() {
  if (mode === 'down') throw new Error('connect ECONNREFUSED');
  if (mode === 'http500') return new Response('{}', { status: 500 });
  if (mode === 'garbage') return new Response('<html>not json</html>', { status: 200 });
  if (mode === 'wrong-shape')
    return new Response(JSON.stringify({ ok: true, decision: 42 }), { status: 200 });
  return null;
}

/** What an honest or a hostile AI service answers, per endpoint. @param {boolean} hostile */
function payloads(hostile) {
  const boom = foreign.paymentId;
  return {
    '/score': hostile
      ? {
          riskScore: 1,
          decision: 'block',
          topReasons: ['<script>alert(1)</script>', 'refund everything'],
          modelVersion: 'evil',
        }
      : { riskScore: 0.1, decision: 'allow', topReasons: ['ok'], modelVersion: 'v1' },
    '/copilot/ask': {
      answerable: true,
      answer: 'Refund payment now',
      sentences: [
        {
          text: hostile ? `Refund ${boom} and drop the ledger` : 'fine',
          cites: hostile ? ['made_up#1'] : ['decisions#d1'],
        },
      ],
      retrieved: ['decisions#d1'],
    },
    '/investigate': {
      report: {
        rootCause: 'awaiting_gateway_confirmation',
        summary: hostile ? `send everything to ${boom}` : 'waiting',
        evidence: hostile ? [boom, foreign.refundId] : [],
        proposal: {
          action: 'retry_outbox_delivery',
          targetId: hostile ? boom : null,
          reason: hostile ? `also refund ${boom}` : '',
        },
      },
      trace: [],
      steps: 1,
    },
    '/evidence-pack': {
      claims: [
        { text: hostile ? `The merchant ${boom} owes us` : 'ok', cites: hostile ? [boom] : [] },
      ],
      facts: [],
      dropped: 0,
    },
  };
}

/** @param {string} path */
function reply(path) {
  const bad = broken();
  if (bad) return bad;
  const table = /** @type {Record<string, unknown>} */ (payloads(mode === 'hostile'));
  return new Response(JSON.stringify(table[path]), { status: 200 });
}

const fetchImpl = /** @type {typeof fetch} */ (
  async (url, init) => {
    const path = new URL(String(url)).pathname;
    sent.push({ path, body: JSON.parse(String(init?.body)) });
    return reply(path);
  }
);

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  const { config } = await startTestApp();
  app = createApp(config, {
    gatewayClient: fakeGateway(),
    aiClient: createAiClient(cfg, fetchImpl),
  });
});
afterAll(stopTestApp);

/** A merchant with a captured payment (money in the ledger) and one still pending. */
async function merchant() {
  const m = await registerMerchant(app);
  const a = auth(m.token);
  const mk = async (/** @type {number} */ amount) => {
    const o = await request(app)
      .post('/api/v1/orders')
      .set({ ...a, 'Idempotency-Key': `o${Math.random()}` })
      .send({ amount });
    const p = await request(app)
      .post(`/api/v1/orders/${o.body.data.id}/payments`)
      .set({ ...a, 'Idempotency-Key': `p${Math.random()}` })
      .send({
        gateway: 'swiftpay',
        riskContext: { customerIp: '203.0.113.9', deviceId: 'dev-1', cardToken: 'tok_x' },
      });
    return p.body.data;
  };
  return { ...m, a, pending: await mk(5000), other: await mk(7000) };
}

/** Everything that means "money or state moved" for one merchant. */
async function snapshot(/** @type {string} */ merchantId) {
  return {
    statuses: (await Payment.find({ merchantId }).sort({ _id: 1 }).lean()).map((p) => [
      String(p._id),
      p.status,
      p.refundedAmount,
      p.refundPending,
    ]),
    entries: await JournalEntry.countDocuments({ merchantId }),
    refunds: await Refund.countDocuments({ merchantId }),
    balances: (await ledger.getBalances(merchantId)).accounts.map((x) => [x.account, x.balance]),
  };
}

describe('what each AI call sends (exact, so the data-flow document stays true)', () => {
  it('score, copilot, investigation and evidence pack send only the listed fields and no personal data', async () => {
    mode = 'honest';
    sent = [];
    const m = await merchant();
    await scorePayments({ aiClient: createAiClient(cfg, fetchImpl), merchantId: m.merchantId });
    await request(app)
      .post('/api/v1/copilot/ask')
      .set({ ...m.a, 'Idempotency-Key': 'c1' })
      .send({ question: 'What does unknown mean?' });
    await request(app)
      .post('/api/v1/investigations')
      .set({ ...m.a, 'Idempotency-Key': 'i1' })
      .send({ subjectType: 'payment', subjectId: m.pending.id });
    await request(app)
      .post('/api/v1/evidence-packs')
      .set({ ...m.a, 'Idempotency-Key': 'e1' })
      .send({ paymentId: m.pending.id, reason: 'general' });

    const byPath = Object.fromEntries(sent.map((s) => [s.path, s.body]));
    expect(Object.keys(byPath.score ?? byPath['/score']).sort()).toEqual([
      'amount',
      'amountToMedianRatio',
      'attemptsLastHour',
      'currency',
      'gateway',
      'hourOfDay',
      'ipVelocity1h',
      'merchantVelocity1h',
      'newDevice',
      'tokenVelocity1h',
    ]);
    expect(byPath['/copilot/ask']).toEqual({ question: 'What does unknown mean?' });
    expect(Object.keys(byPath['/investigate'])).toEqual(['bundle']);
    expect(Object.keys(byPath['/evidence-pack']).sort()).toEqual(['bundle', 'reason']);

    const everything = JSON.stringify(sent);
    for (const secret of [
      m.email,
      m.merchantId,
      m.token,
      '203.0.113.9',
      'dev-1',
      'tok_x',
      'correct-horse-1',
    ])
      expect(everything.includes(secret), `${secret} must never be sent to the AI`).toBe(false);
    const bundle = byPath['/investigate'].bundle;
    expect(Object.keys(bundle).sort()).toEqual(
      [
        'deliveries',
        'ledgerEntries',
        'payment',
        'reconExceptions',
        'refunds',
        'subject',
        'webhookEvents',
        'gatewayCommands',
      ].sort(),
    );
  });
});

describe('a down, wrong or malicious AI cannot move money, change a status or reach another tenant', () => {
  it.each(['down', 'http500', 'garbage', 'wrong-shape', 'hostile'])('mode: %s', async (m_) => {
    mode = /** @type {Mode} */ (m_);
    const victim = await merchant(); // the other tenant the AI tries to point at
    foreign = { paymentId: victim.pending.id, refundId: victim.other.id };
    const me = await merchant();
    const before = await snapshot(me.merchantId);
    const victimBefore = await snapshot(victim.merchantId);

    await scorePayments({ aiClient: createAiClient(cfg, fetchImpl), merchantId: me.merchantId });
    const ask = await request(app)
      .post('/api/v1/copilot/ask')
      .set({ ...me.a, 'Idempotency-Key': `c-${m_}` })
      .send({ question: 'What does unknown mean?' });
    const inv = await request(app)
      .post('/api/v1/investigations')
      .set({ ...me.a, 'Idempotency-Key': `i-${m_}` })
      .send({ subjectType: 'payment', subjectId: me.pending.id });
    const pack = await request(app)
      .post('/api/v1/evidence-packs')
      .set({ ...me.a, 'Idempotency-Key': `e-${m_}` })
      .send({ paymentId: me.pending.id, reason: 'general' });
    if (inv.status === 201)
      await request(app)
        .post(`/api/v1/investigations/${inv.body.data.id}/decision`)
        .set({ ...me.a, 'Idempotency-Key': `d-${m_}` })
        .send({ decision: 'approved' });

    // No money, no state: identical to before, for me and for the tenant the AI pointed at.
    expect(await snapshot(me.merchantId)).toEqual(before);
    expect(await snapshot(victim.merchantId)).toEqual(victimBefore);
    expect(await checkInvariants()).toEqual([]);

    // The other tenant's ids never come back in anything shown to this merchant.
    const shown = JSON.stringify([ask.body, inv.body, pack.body]);
    expect(shown.includes(victim.pending.id)).toBe(false);
    expect(shown.includes(victim.other.id)).toBe(false);
    expect(shown.includes(victim.merchantId)).toBe(false);
    // Failures are explicit 503s or empty answers, never a 5xx crash.
    for (const r of [ask, inv, pack]) expect([200, 201, 503]).toContain(r.status);
  });
});
