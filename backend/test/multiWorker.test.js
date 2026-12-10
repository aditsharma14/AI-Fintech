// Multi-worker proof (S3): three copies of every background job run at once on the same data; each item takes effect exactly once.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { createApp } from '../src/app.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { pollPendingPayments } from '../src/workers/paymentPoller.js';
import { resolveCreatedPayments } from '../src/workers/paymentSweeper.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { scorePayments } from '../src/workers/riskScorer.js';
import { retryDueEvents } from '../src/services/webhookService.js';
import { reconcile } from '../src/services/reconciliationService.js';
import { foldDeltas } from '../src/services/balanceCheckpoint.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { buildBankStatement, buildSettlementFile } from '../mockgw/settlement.js';

const gw = fakeGateway();
/** @type {import('express').Express} */
let app;
/** @type {import('../src/config.js').Config} */
let config;
beforeAll(async () => {
  ({ app, config } = await startTestApp(gw));
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
const COPIES = 3;
/** Runs the same job in COPIES simulated worker processes at the same moment. @template T @param {() => Promise<T>} job */
const threeAtOnce = (job) => Promise.all(Array.from({ length: COPIES }, job));
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** @typedef {{ token: string }} Merchant */
/** @typedef {Awaited<ReturnType<typeof pendingPayment>>} Pending */

/** Poller: stuck upislow payments the gateway says are captured. @param {Merchant} m @param {Date} old */
async function seedStuck(m, old) {
  const stuck = [];
  for (let i = 0; i < 5; i++) {
    const p = await pendingPayment(app, m.token, 80000 + i, 'upislow');
    await Payment.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(p.id) },
      { $set: { updatedAt: old, createdAt: old } },
    );
    gw.setStatus(p.gatewayPaymentId, 'captured');
    stuck.push(p);
  }
  return stuck;
}

/** One order paid through a gateway whose create call times out after creating. @param {Merchant} m @param {import('express').Express} createdApp @param {number} amount */
async function createdWithTimeout(m, createdApp, amount) {
  const order = await request(app).post('/api/v1/orders').set(auth(m.token)).send({ amount });
  await request(createdApp)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(m.token))
    .send({ gateway: 'swiftpay' });
  return Payment.findOne({ orderId: order.body.data.id });
}

/** Sweeper + retry worker: payments left in `created` whose gateway create timed out, with a capture webhook already deferred. @param {Merchant} m @param {ReturnType<typeof fakeGateway>} gwCreated */
async function seedCreated(m, gwCreated) {
  gwCreated.setCreateMode('timeout_after_creating');
  const createdApp = createApp(config, { gatewayClient: gwCreated });
  const created = [];
  for (let i = 0; i < 4; i++) {
    const payment = await createdWithTimeout(m, createdApp, 30000 + i);
    const id = String(payment?._id);
    const gatewayPaymentId = String(gwCreated.payments.get(id)?.gatewayPaymentId);
    await Payment.updateOne({ _id: payment?._id }, { $set: { gatewayPaymentId } });
    const evt = event('payment.captured', {
      gatewayPaymentId,
      reference: id,
      amount: 30000 + i,
      currency: 'INR',
    });
    const res = await postWebhook(app, 'swiftpay', evt);
    expect(res.body.data.status).toBe('deferred');
    created.push(id);
  }
  return created;
}

/** Refund resolver: refunds whose gateway call timed out after the gateway processed them. @param {Merchant} m @param {ReturnType<typeof fakeGateway>} gwRefund */
async function seedRefunds(m, gwRefund) {
  const refundApp = createApp(config, { gatewayClient: gwRefund });
  /** @type {string[]} */
  const refundIds = [];
  for (let i = 0; i < 4; i++) {
    const p = await pendingPayment(app, m.token, 20000 + i);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    gwRefund.setRefundMode('timeout_after_processing');
    const r = await request(refundApp)
      .post(`/api/v1/payments/${p.id}/refunds`)
      .set(auth(m.token))
      .set('Idempotency-Key', `mw-${i}`)
      .send({ amount: 5000 });
    expect(r.body.data.status).toBe('unknown');
    refundIds.push(r.body.data.id);
  }
  return refundIds;
}

/** Reconciliation: captured payments the mock gateway would list in a settlement file, and a source that serves them. @param {Merchant} m */
async function seedRecon(m) {
  /** @type {Pending[]} */
  const recon = [];
  for (let i = 0; i < 4; i++) {
    const p = await pendingPayment(app, m.token, 10000 + i * 111);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    recon.push(p);
  }
  const file = (/** @type {string} */ date) =>
    buildSettlementFile({
      payments: recon.map((p) => ({
        id: p.gatewayPaymentId,
        gateway: 'swiftpay',
        reference: p.id,
        amount: p.amount,
        status: 'captured',
        capturedAt: Date.now(),
      })),
      gateway: 'swiftpay',
      date,
      anomalies: {},
    });
  const source = {
    getSettlementFile: async (/** @type {{ date: string }} */ { date }) => ({
      rows: file(date).rows,
    }),
    getBankStatement: async (/** @type {{ date: string }} */ { date }) =>
      buildBankStatement(file(date)),
  };
  return { recon, source };
}

/** A fetch that counts each body it delivers, and a scorer that counts each amount it scores. */
function countingDoubles() {
  /** @type {Map<string, number>} */
  const sent = new Map();
  const fetchImpl = /** @type {typeof fetch} */ (
    async (_url, init) => {
      const body = String(init?.body);
      sent.set(body, (sent.get(body) ?? 0) + 1);
      await sleep(2);
      return new Response('', { status: 200 });
    }
  );
  const aiClient = {
    score: async () => ({
      riskScore: 0.1,
      decision: /** @type {const} */ ('allow'),
      topReasons: [],
      modelVersion: 'mw-test',
    }),
  };
  return { sent, fetchImpl, aiClient };
}

/** @param {Pending[]} stuck Each stuck payment captured exactly once (2 entries, one capture history item). */
async function expectStuckCapturedOnce(stuck) {
  for (const p of stuck) {
    const doc = await Payment.findById(p.id);
    expect(doc?.status).toBe('captured');
    expect(
      await JournalEntry.countDocuments({ reference: p.id, reversalOf: { $exists: false } }),
    ).toBeGreaterThanOrEqual(2);
    expect(doc?.history.filter((h) => h.to === 'captured')).toHaveLength(1);
  }
}

/** @param {string[]} created Each created payment is pending->captured exactly once. */
async function expectCreatedCapturedOnce(created) {
  for (const id of created) {
    const doc = await Payment.findById(id);
    expect(doc?.status).toBe('captured');
    expect(doc?.history.filter((h) => h.to === 'captured')).toHaveLength(1);
    expect(doc?.history.filter((h) => h.to === 'pending')).toHaveLength(1);
  }
}

/** Each unknown refund settled once, one gateway-side refund per reference, books consistent. @param {string[]} refundIds @param {ReturnType<typeof fakeGateway>} gwRefund */
async function expectRefundsSettledOnce(refundIds, gwRefund) {
  for (const id of refundIds) {
    const r = await Refund.findById(id);
    expect(r?.status).toBe('processed');
    const settles = await JournalEntry.countDocuments({
      reference: String(r?.paymentId),
      idempotencyKey: `refund-settle:${id}`,
    });
    expect(settles).toBeLessThanOrEqual(1);
  }
  expect(gwRefund.refunds.size).toBe(refundIds.length);
}

/** @param {Pending[]} recon Each payment settled once. */
async function expectSettledOnce(recon) {
  for (const p of recon) {
    const doc = await Payment.findById(p.id);
    expect(doc?.settledAt).toBeTruthy();
    const settles = await JournalEntry.countDocuments({
      reference: p.id,
      idempotencyKey: { $regex: '^settle' },
    });
    expect(settles).toBe(1);
  }
}

/** @param {Map<string, number>} sent */
async function expectScoredAndDeliveredOnce(sent) {
  // Scorer: every payment scored once in effect (stored once), none left pending.
  expect(await Payment.countDocuments({ riskPending: true })).toBe(0);
  expect(await Payment.countDocuments({ riskModelVersion: 'mw-test' })).toBe(
    await Payment.countDocuments({}),
  );
  // Outbox: no event body was delivered twice, and nothing is left undelivered.
  expect(sent.size).toBeGreaterThan(15); // not vacuous: many events were really delivered
  expect([...sent.values()].every((n) => n === 1)).toBe(true);
  expect(await OutboxEvent.countDocuments({ status: 'pending' })).toBe(0);
  expect(await OutboxEvent.countDocuments({ status: 'delivered' })).toBe(sent.size);
}

describe('three workers per job on shared data', () => {
  it('poller, sweeper, refund resolver, retry worker, scorer, reconciliation, checkpoint and outbox each act once per item', async () => {
    const m = await registerMerchant(app);
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(auth(m.token))
      .send({ url: 'http://merchant.test/hooks' });
    const stuck = await seedStuck(m, new Date(Date.now() - 10 * 60_000));
    const gwCreated = fakeGateway();
    const created = await seedCreated(m, gwCreated);
    const gwRefund = fakeGateway();
    const refundIds = await seedRefunds(m, gwRefund);
    const { recon, source } = await seedRecon(m);
    const tomorrow = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);

    // The sweeper must move `created` payments to pending before the retry worker can apply their deferred captures.
    await threeAtOnce(() => resolveCreatedPayments({ gatewayClient: gwCreated, olderThanMs: 0 }));
    await WebhookEvent.updateMany(
      { status: 'deferred' },
      { $set: { nextRetryAt: new Date(Date.now() - 1000) } },
    );
    const { sent, fetchImpl, aiClient } = countingDoubles();

    // Everything at once, three copies each.
    await Promise.all([
      threeAtOnce(() => pollPendingPayments({ gatewayClient: gw })),
      threeAtOnce(() => retryDueEvents()),
      threeAtOnce(() => resolveRefunds({ gatewayClient: gwRefund, staleAfterMs: 0 })),
      threeAtOnce(() => reconcile({ source, gateway: 'swiftpay', date: tomorrow })),
      threeAtOnce(() => scorePayments({ aiClient })),
      threeAtOnce(() => foldDeltas()),
    ]);
    await threeAtOnce(() => dispatchOutbox({ fetchImpl, baseDelayMs: 1 }));
    await threeAtOnce(() => foldDeltas());

    await expectStuckCapturedOnce(stuck);
    await expectCreatedCapturedOnce(created);
    await expectRefundsSettledOnce(refundIds, gwRefund);
    await expectSettledOnce(recon);
    await expectScoredAndDeliveredOnce(sent);
    // And the books agree after all of it.
    expect(await checkInvariants()).toEqual([]);
  }, 120000);
});
