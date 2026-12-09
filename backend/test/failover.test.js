// Failover proof (S3): step down the primary of a real 3-node replica set in the middle of captures and refunds; the books must stay correct.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { withCountedTransaction } from '../src/db/transaction.js';
import { counterSnapshot } from '../src/lib/metrics.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { foldDeltas } from '../src/services/balanceCheckpoint.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';
import { resolveCreatedPayments } from '../src/workers/paymentSweeper.js';

/** @type {MongoMemoryReplSet} */
let rs;
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 3 } });
  await connectDb(rs.getUri(), 'failover', { applyValidator: true });
  const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4' });
  app = createApp(config, { gatewayClient: fakeGateway() });
}, 120000);
afterAll(async () => {
  await disconnectDb();
  await rs?.stop();
});

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const adminCmd = (/** @type {object} */ c) =>
  /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db))
    .admin()
    .command(c);

/**
 * What a gateway or API client does: send again until the answer is not a server error. Returns the failed statuses seen.
 * @param {() => Promise<{ status: number }>} send
 */
async function untilAnswered(send) {
  /** @type {number[]} */
  const failures = [];
  for (let i = 0; i < 300; i++) {
    let status = 0;
    try {
      status = (await send()).status;
    } catch {
      status = 599; // connection-level failure
    }
    if (status < 500) return { status, failures };
    failures.push(status);
    await sleep(200);
  }
  throw new Error('request never succeeded within the retry budget');
}

const primary = async () => String((await adminCmd({ hello: 1 })).primary);

/** A promise plus the function that opens it. */
function deferred() {
  /** @type {() => void} */
  let open = () => {};
  const promise = new Promise((resolve) => {
    open = () => resolve(undefined);
  });
  return { promise, open };
}

/**
 * Triggers the step-down once enough of the load has completed, so it lands in the middle of it.
 * Returns the primary before and the progress at the moment of the step-down.
 * @param {() => number} progress
 * @param {number} threshold
 * @param {() => void} [onIssued] called as soon as the step-down command is sent
 */
async function stepDownWhen(progress, threshold, onIssued = () => {}) {
  while (progress() < threshold) await sleep(5);
  const before = await primary();
  const at = progress();
  const issued = adminCmd({ replSetStepDown: 8, secondaryCatchUpPeriodSecs: 5, force: true }).catch(
    () => {},
  );
  onIssued(); // requests held back behind the gate start now, while the election is under way
  await issued;
  return { before, at };
}

/** Polls until a primary other than `old` is writable. @param {string} old */
async function waitForNewPrimary(old) {
  for (let i = 0; i < 600; i++) {
    const h = await adminCmd({ hello: 1 }).catch(() => null);
    if (h && h.isWritablePrimary && String(h.primary) !== old) return String(h.primary);
    await sleep(50);
  }
  throw new Error('no new primary elected');
}

/**
 * Deterministic disruption: a transaction has written (uncommitted) on the primary when the step-down happens, so it
 * is guaranteed to be hit. Reports the error labels the in-flight transaction saw and how often the callback ran.
 * @param {() => number} progress completed captures so far
 * @param {number} threshold start the step-down once this many have completed
 */
async function inFlightTransactionAcrossStepDown(progress, threshold, onIssued = () => {}) {
  const probe = mongoose.connection.collection('failover_probe');
  const key = `probe-${Date.now()}`;
  const session = await mongoose.startSession();
  /** @type {string[][]} */
  const labelsPerAttempt = [];
  let attempts = 0;
  let before = '';
  let at = -1;
  try {
    await withCountedTransaction(session, 'failover_probe', async () => {
      attempts += 1;
      await probe.insertOne({ key, attempt: attempts }, { session }); // written, not committed
      if (attempts > 1) return; // the retry runs on the new primary and commits
      while (progress() < threshold) await sleep(5);
      before = await primary();
      at = progress();
      const issued = adminCmd({
        replSetStepDown: 8,
        secondaryCatchUpPeriodSecs: 5,
        force: true,
      }).catch(() => {});
      onIssued();
      await issued;
      await waitForNewPrimary(before);
      try {
        await probe.insertOne({ key, attempt: 'after-election' }, { session });
        await session.commitTransaction();
      } catch (e) {
        labelsPerAttempt.push(/** @type {string[]} */ (/** @type {any} */ (e).errorLabels ?? []));
        throw e; // withTransaction decides whether to retry from the labels
      }
      labelsPerAttempt.push([]);
    });
  } finally {
    await session.endSession();
  }
  const committed = await probe.find({ key }).toArray();
  return { before, at, attempts, labelsPerAttempt, committed };
}

describe('primary step-down during load', () => {
  it('captures and refunds retried through an election leave a balanced ledger, one effect each, valid states', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const N = 24;
    const payments = [];
    for (let i = 0; i < N; i++) payments.push(await pendingPayment(app, m.token, 50000 + i));

    let done = 0;
    const allFailures = /** @type {number[]} */ ([]);
    // Deterministic: only the first 6 captures may finish before the step-down is issued; the rest wait behind a gate
    // that opens when it is, so the election always lands while captures are still outstanding (no timing race).
    const gate1 = deferred();
    const probeRun = inFlightTransactionAcrossStepDown(() => done, 6, gate1.open);
    // Phase 1: all captures at once; the step-down lands while most are in flight.
    await Promise.all(
      payments.map(async (p, i) => {
        if (i >= 6) await gate1.promise;
        const r = await untilAnswered(() => postWebhook(app, 'swiftpay', capturedEvent(p)));
        allFailures.push(...r.failures);
        expect(r.status).toBe(200);
        done += 1;
      }),
    );
    const sd1 = await probeRun;
    expect(sd1.at).toBeLessThan(N); // the election happened while captures were still in flight
    // The transaction that had written on the old primary was hit by the election, deterministically:
    expect(sd1.labelsPerAttempt[0]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^(TransientTransactionError|UnknownTransactionCommitResult)$/),
      ]),
    );
    // ...and our retry path completed it exactly once, on the new primary.
    expect(sd1.attempts).toBeGreaterThanOrEqual(2);
    expect(sd1.committed).toHaveLength(1);
    expect(
      counterSnapshot('aegis_txn_retries_total', { name: 'failover_probe' }),
    ).toBeGreaterThanOrEqual(1);

    // Phase 2: a second election while refunds are in flight.
    let refunded = 0;
    const gate2 = deferred();
    const stepdown2 = stepDownWhen(() => refunded, 4, gate2.open);
    await Promise.all(
      payments.map(async (p, i) => {
        if (i >= 4) await gate2.promise;
        const r = await untilAnswered(() =>
          request(app)
            .post(`/api/v1/payments/${p.id}/refunds`)
            .set(auth)
            .set('Idempotency-Key', `fo-${i}`)
            .send({ amount: 1000 }),
        );
        allFailures.push(...r.failures);
        expect([201, 202]).toContain(r.status);
        refunded += 1;
      }),
    );
    const sd2 = await stepdown2;
    expect(sd2.at).toBeLessThan(N);
    expect(await primary()).not.toBe(sd2.before); // a different node really took over

    expect(sd2.before).not.toBe(sd1.before); // the first election also moved the primary
    const txnRetries = [
      'failover_probe',
      'webhook_event',
      'refund_reserve',
      'transition',
      'ledger_post',
      'refund_cancel',
    ].reduce((n, name) => n + counterSnapshot('aegis_txn_retries_total', { name }), 0);
    console.info(
      `failover: ${allFailures.length} client-visible retries ${JSON.stringify([...new Set(allFailures)])}, ${txnRetries} transaction retries absorbed by the driver`,
    );
    // The election must have been felt somewhere (visible to clients or absorbed by transaction retries), or the test proves nothing.
    expect(allFailures.length + txnRetries).toBeGreaterThan(0);
    // What the workers would do afterwards.
    await resolveRefunds({ gatewayClient: fakeGateway() }).catch(() => {});
    await resolveCreatedPayments({ gatewayClient: fakeGateway() }).catch(() => {});
    await foldDeltas();

    expect(
      allFailures.every((s) => s === 503 || s === 599),
      `unexpected statuses ${[...new Set(allFailures)]}`,
    ).toBe(true);
    // The ledger invariant: every entry balanced, trial balance zero, snapshots equal the journal.
    expect(await checkInvariants()).toEqual([]);
    // One effect each: two journal entries per capture (despite retries) and one refund per idempotency key.
    for (const p of payments) {
      expect(
        await JournalEntry.countDocuments({ reference: p.id, reversalOf: { $exists: false } }),
      ).toBeGreaterThanOrEqual(2);
      expect(
        await OutboxEvent.countDocuments({ aggregateId: p.id, type: 'payment.captured' }),
      ).toBe(1);
    }
    expect(await Refund.countDocuments({ merchantId: m.merchantId })).toBe(N);
    // Every payment ends in a valid state with consistent refund accounting.
    for (const doc of await Payment.find({ merchantId: m.merchantId }).lean()) {
      expect(['captured', 'partially_refunded']).toContain(doc.status);
      expect((doc.refundedAmount ?? 0) + (doc.refundPending ?? 0)).toBe(1000);
    }
  }, 180000);
});
