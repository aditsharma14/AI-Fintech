// Game-day scenario 4: AI service down (503 + blackhole); assert payment create stays 201 and scorer degrades to review.
import assert from 'node:assert/strict';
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
} from './lib/harness.mjs';

/** Runs Scenario 4: AI service returns 503 then blackholes; payments and ledger remain unaffected. */
export async function run() {
  const stack = await startLocalStack();
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-AI-Down-Co');
    stack.aiProxy.setFault('error503');
    const p1 = await createOrderAndPayment(stack, token, 'swiftpay', 11000);
    assert.equal(p1.paymentRes.status, 201);
    await payAtMockgw(stack.gwUrl, p1.paymentRes.data.gatewayPaymentId);

    stack.aiProxy.setFault('blackhole');
    const p2 = await createOrderAndPayment(stack, token, 'swiftpay', 22000);
    assert.equal(p2.paymentRes.status, 201);
    await payAtMockgw(stack.gwUrl, p2.paymentRes.data.gatewayPaymentId);

    await drainWorker(stack, { passes: 4, staleAfterMs: 0, olderThanMs: 60_000 });
    const d1 = await apiCall(stack.apiUrl, `/payments/${p1.paymentRes.data.id}`, { token });
    const d2 = await apiCall(stack.apiUrl, `/payments/${p2.paymentRes.data.id}`, { token });
    assert.equal(d1.data.status, 'captured');
    assert.equal(d2.data.status, 'captured');
    assert.equal(d1.data.riskDecision, 'review');
    assert.equal(d2.data.riskDecision, 'review');
    assert.deepEqual(d1.data.riskReasons, ['ai_unavailable']);

    // Recover AI and ensure subsequent payments receive real scores.
    stack.aiProxy.setFault('normal');
    const p3 = await createOrderAndPayment(stack, token, 'swiftpay', 13000);
    await payAtMockgw(stack.gwUrl, p3.paymentRes.data.gatewayPaymentId);
    await drainWorker(stack, { passes: 4, staleAfterMs: 0, olderThanMs: 60_000 });
    const d3 = await apiCall(stack.apiUrl, `/payments/${p3.paymentRes.data.id}`, { token });
    assert.equal(d3.data.riskDecision, 'allow');

    await assertPostConditions();
    const snap = await snapshotMetricsAndAlerts();
    return {
      scenario: '04-ai-service-down',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        degradedDecisions: [d1.data.riskDecision, d2.data.riskDecision],
        recoveredDecision: d3.data.riskDecision,
        aiRequestsAttempted: stack.aiProxy.state.requests,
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
