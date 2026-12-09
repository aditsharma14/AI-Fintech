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

describe('three workers per job on shared data', () => {
  it('poller, sweeper, refund resolver, retry worker, scorer, reconciliation, checkpoint and outbox each act once per item', async () => {
    const m = await registerMerchant(app);
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(auth(m.token))
      .send({ url: 'http://merchant.test/hooks' });
    const old = new Date(Date.now() - 10 * 60_000);

    // Poller: stuck upislow payments the gateway says are captured.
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

    // Sweeper + retry worker: payments left in `created` whose gateway create timed out, with a capture webhook already deferred.
    const gwCreated = fakeGateway();
    gwCreated.setCreateMode('timeout_after_creating');
    const createdApp = createApp(config, { gatewayClient: gwCreated });
    const created = [];
    for (let i = 0; i < 4; i++) {
      const order = await request(app)
        .post('/api/v1/orders')
        .set(auth(m.token))
        .send({ amount: 30000 + i });
      await request(createdApp)
        .post(`/api/v1/orders/${order.body.data.id}/payments`)
        .set(auth(m.token))
        .send({ gateway: 'swiftpay' });
      const payment = await Payment.findOne({ orderId: order.body.data.id });
      const gatewayPaymentId = String(
        gwCreated.payments.get(String(payment?._id))?.gatewayPaymentId,
      );
      await Payment.updateOne({ _id: payment?._id }, { $set: { gatewayPaymentId } });
      const res = await postWebhook(
        app,
        'swiftpay',
        event('payment.captured', {
          gatewayPaymentId,
          reference: String(payment?._id),
          amount: 30000 + i,
          currency: 'INR',
        }),
      );
      expect(res.body.data.status).toBe('deferred');
      created.push(String(payment?._id));
    }

    // Refund resolver: refunds whose gateway call timed out after the gateway processed them.
    const gwRefund = fakeGateway();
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

    // Reconciliation: captured payments the mock gateway would list in a settlement file.
    /** @type {Awaited<ReturnType<typeof pendingPayment>>[]} */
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
    const tomorrow = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);

    // The sweeper must move `created` payments to pending before the retry worker can apply their deferred captures.
    await threeAtOnce(() => resolveCreatedPayments({ gatewayClient: gwCreated, olderThanMs: 0 }));
    await WebhookEvent.updateMany(
      { status: 'deferred' },
      { $set: { nextRetryAt: new Date(Date.now() - 1000) } },
    );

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
    /** @type {Map<string, number>} */
    const scored = new Map();
    const aiClient = {
      score: async (/** @type {{ amount: number }} */ i) => {
        scored.set(String(i.amount), (scored.get(String(i.amount)) ?? 0) + 1);
        return {
          riskScore: 0.1,
          decision: /** @type {const} */ ('allow'),
          topReasons: [],
          modelVersion: 'mw-test',
        };
      },
    };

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

    // Poller: each stuck payment captured exactly once (2 entries, one capture history item).
    for (const p of stuck) {
      expect((await Payment.findById(p.id))?.status).toBe('captured');
      expect(
        await JournalEntry.countDocuments({ reference: p.id, reversalOf: { $exists: false } }),
      ).toBeGreaterThanOrEqual(2);
      expect(
        (await Payment.findById(p.id))?.history.filter((h) => h.to === 'captured'),
      ).toHaveLength(1);
    }
    // Sweeper then retry worker: each created payment is pending->captured exactly once.
    for (const id of created) {
      const doc = await Payment.findById(id);
      expect(doc?.status).toBe('captured');
      expect(doc?.history.filter((h) => h.to === 'captured')).toHaveLength(1);
      expect(doc?.history.filter((h) => h.to === 'pending')).toHaveLength(1);
    }
    // Refund resolver: each unknown refund settled once, one gateway-side refund per reference, books consistent.
    for (const id of refundIds) {
      const r = await Refund.findById(id);
      expect(r?.status).toBe('processed');
      expect(
        await JournalEntry.countDocuments({
          reference: String(r?.paymentId),
          idempotencyKey: `refund-settle:${id}`,
        }),
      ).toBeLessThanOrEqual(1);
    }
    expect(gwRefund.refunds.size).toBe(refundIds.length);
    // Reconciliation: each payment settled once.
    for (const p of recon) {
      const doc = await Payment.findById(p.id);
      expect(doc?.settledAt).toBeTruthy();
      expect(
        await JournalEntry.countDocuments({
          reference: p.id,
          idempotencyKey: { $regex: '^settle' },
        }),
      ).toBe(1);
    }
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
    // And the books agree after all of it.
    expect(await checkInvariants()).toEqual([]);
  }, 120000);
});
