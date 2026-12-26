// Game-day scenario 5: merchant endpoint down creates outbox backlog + dead letters; restore, redeliver, drain.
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
  snapshotMetricsAndAlerts,
  startLocalStack,
  waitForPaymentStatus,
} from './lib/harness.mjs';
import { OutboxEvent } from '../../backend/src/models/outboxEvent.js';

/** Four payments, each paid at the mock gateway and captured while the sink fails. */
async function captureFour(stack, token) {
  for (let i = 0; i < 4; i++) {
    const { paymentRes } = await createOrderAndPayment(stack, token, 'swiftpay', 8000 + i * 100);
    assert.equal(paymentRes.status, 201);
    await payAtMockgw(stack.gwUrl, paymentRes.data.gatewayPaymentId);
    await waitForPaymentStatus(stack.apiUrl, token, paymentRes.data.id, ['captured']);
  }
}

/** Lists the dead deliveries and redelivers each one through the API; returns the list answer. */
async function redeliverDead(stack, token) {
  const deadList = await apiCall(stack.apiUrl, '/webhook-deliveries?status=dead', { token });
  assert.equal(deadList.status, 200);
  for (const evt of deadList.data) {
    const redeliver = await apiCall(stack.apiUrl, `/webhook-deliveries/${evt.id}/redeliver`, {
      method: 'POST',
      token,
      idem: randomUUID(),
    });
    assert.equal(redeliver.status, 200);
  }
  return deadList;
}

/** Runs Scenario 5: Merchant sink fails 500 -> OutboxBacklog + OutboxDeadLetters -> restore & redeliver. */
export async function run() {
  const stack = await startLocalStack({ outboxMaxAttempts: 2 });
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-Outbox-Co');
    stack.sink.status = 500;

    await captureFour(stack, token);

    // Backdate pending outbox age directly on collection to assert OutboxBacklog alert condition before dead-lettering.
    await OutboxEvent.collection.updateMany(
      { status: 'pending' },
      { $set: { createdAt: new Date(Date.now() - 700_000) } },
    );
    const backlogSnap = await snapshotMetricsAndAlerts();
    assert.equal(backlogSnap.alerts.OutboxBacklog, true, 'Expected OutboxBacklog alert');

    // Run dispatcher retries until events transition to dead (maxAttempts=2).
    for (let i = 0; i < 4; i++) {
      await OutboxEvent.updateMany({ status: 'pending' }, { $set: { nextAttemptAt: new Date(0) } });
      await drainWorker(stack, { passes: 1, staleAfterMs: 60_000, olderThanMs: 60_000 });
    }
    const deadSnap = await snapshotMetricsAndAlerts();
    assert.equal(deadSnap.alerts.OutboxDeadLetters, true, 'Expected OutboxDeadLetters alert');

    // Restore merchant sink and redeliver via API.
    stack.sink.status = 200;
    const deadList = await redeliverDead(stack, token);
    await drainWorker(stack, { passes: 4, staleAfterMs: 60_000, olderThanMs: 60_000 });
    await assertPostConditions();
    const afterSnap = await snapshotMetricsAndAlerts();
    return {
      scenario: '05-outbox-backlog',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        deadEventsRedelivered: deadList.data.length,
        deliveredTotal: stack.sink.received.length,
        backlogAlerts: backlogSnap.alerts,
        deadAlerts: deadSnap.alerts,
        afterAlerts: afterSnap.alerts,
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
