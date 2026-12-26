// Game-day scenario 1: step down/kill Mongo primary mid-traffic; assert failover, balanced ledger, drained outbox, retry metrics.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  apiCall,
  assertPostConditions,
  createOrderAndPayment,
  drainWorker,
  payAtMockgw,
  registerAndHook,
  sleep,
  snapshotMetricsAndAlerts,
  startLocalStack,
  waitForPaymentStatus,
} from './lib/harness.mjs';

/** Retries an API call on 5xx/599 during replica set election, just like an idempotent client. */
async function retryApi(apiUrl, path, opts) {
  for (let i = 0; i < 40; i++) {
    const res = await apiCall(apiUrl, path, opts);
    if (res.status < 500) return res;
    await sleep(150);
  }
  throw new Error(`API did not recover for ${path}`);
}

/** Forces a primary step-down on the 3-node replica set and returns old/new primary addresses. */
async function stepDownPrimary(mongoose) {
  const admin = mongoose.connection.db.admin();
  const before = String((await admin.command({ hello: 1 })).primary);
  await admin
    .command({ replSetStepDown: 8, secondaryCatchUpPeriodSecs: 5, force: true })
    .catch(() => {});
  for (let i = 0; i < 600; i++) {
    const h = await admin.command({ hello: 1 }).catch(() => null);
    if (h?.isWritablePrimary && String(h.primary) !== before) {
      return { before, after: String(h.primary) };
    }
    await sleep(50);
  }
  throw new Error('Replica set did not elect a new primary');
}

/** Creates payments of slightly different amounts, each answered 201; returns the payments. */
async function createPayments(stack, token, count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    const { paymentRes } = await createOrderAndPayment(stack, token, 'swiftpay', 12000 + i * 100);
    assert.equal(paymentRes.status, 201);
    items.push(paymentRes.data);
  }
  return items;
}

/** Issues refunds while the driver reconnects and retries any transient election errors. */
async function refundAll(stack, token, items) {
  const refundResponses = await Promise.all(
    items.map((p) =>
      retryApi(stack.apiUrl, `/payments/${p.id}/refunds`, {
        method: 'POST',
        token,
        body: { amount: 4000 },
        idem: randomUUID(),
      }),
    ),
  );
  assert.ok(refundResponses.every((r) => r.status === 201 || r.status === 202));
}

/** Runs Scenario 1: Kill Mongo primary during concurrent payments and refunds. */
export async function run() {
  const stack = await startLocalStack();
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-Primary-Co');
    const items = await createPayments(stack, token, 6);
    const electionPromise = stepDownPrimary(stack.mongoose);
    const payResults = await Promise.all(
      items.map((p) => payAtMockgw(stack.gwUrl, p.gatewayPaymentId)),
    );
    assert.equal(payResults.length, 6);
    const election = await electionPromise;
    await Promise.all(
      items.map((p) => waitForPaymentStatus(stack.apiUrl, token, p.id, ['captured'])),
    );

    await refundAll(stack, token, items);
    await drainWorker(stack, { passes: 6, staleAfterMs: 0, olderThanMs: 0 });
    await assertPostConditions();
    const snap = await snapshotMetricsAndAlerts();
    return {
      scenario: '01-kill-mongo-primary',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        primaryBefore: election.before,
        primaryAfter: election.after,
        payments: items.length,
        txnAttemptsCapture: snap.metrics.txnAttemptsCapture,
        txnRetriesCapture: snap.metrics.txnRetriesCapture,
        alertsSnapshot: snap.alerts,
      },
    };
  } finally {
    await stack.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const res = await run();
  console.log(JSON.stringify(res, null, 2));
}
