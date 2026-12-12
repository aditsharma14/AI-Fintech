// Game-day scenario 2: inject gateway latency and blackhole faults; verify sweeper/resolver recovery, no double ops, alerts.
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
import { Payment } from '../../backend/src/models/payment.js';
import { Refund } from '../../backend/src/models/refund.js';

/** Backdates open created/unknown records so alert age thresholds trigger during outage check. */
async function backdateAndCheckAlerts() {
  await Payment.collection.updateMany(
    { status: 'created' },
    { $set: { createdAt: new Date(Date.now() - 120_000) } },
  );
  await Refund.collection.updateMany(
    { status: 'unknown' },
    { $set: { updatedAt: new Date(Date.now() - 360_000) } },
  );
  const duringOutage = await snapshotMetricsAndAlerts();
  assert.equal(duringOutage.alerts.RefundsUnknown, true, 'Expected RefundsUnknown alert');
  assert.equal(duringOutage.alerts.StuckRefunds, true, 'Expected StuckRefunds alert');
  return duringOutage;
}

/** Runs Scenario 2: Gateway latency (> timeout) and blackhole during payment create + refund. */
export async function run() {
  const stack = await startLocalStack({ gatewayTimeoutMs: 250 });
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-Gateway-Co');

    // Phase A: blackhole gateway during payment creation -> stays `created` (502), sweeper resolves later.
    stack.gwProxy.setFault('blackhole');
    const createdBlackhole = await createOrderAndPayment(stack, token, 'swiftpay', 15000);
    assert.equal(createdBlackhole.paymentRes.status, 502);

    // Phase B: healthy capture, then inject latency > 250ms on refund -> refund enters `unknown`.
    stack.gwProxy.setFault('normal');
    const healthy = await createOrderAndPayment(stack, token, 'swiftpay', 20000);
    assert.equal(healthy.paymentRes.status, 201);
    await payAtMockgw(stack.gwUrl, healthy.paymentRes.data.gatewayPaymentId);
    await waitForPaymentStatus(stack.apiUrl, token, healthy.paymentRes.data.id, ['captured']);

    stack.gwProxy.setFault('latency', 600);
    const refundRes = await apiCall(
      stack.apiUrl,
      `/payments/${healthy.paymentRes.data.id}/refunds`,
      {
        method: 'POST',
        token,
        body: { amount: 5000 },
        idem: randomUUID(),
      },
    );
    assert.equal(refundRes.status, 202);
    const duringOutage = await backdateAndCheckAlerts();

    // Phase C: restore gateway and run sweeper + refund resolver; verify full recovery.
    stack.gwProxy.setFault('normal');
    await drainWorker(stack, { passes: 6, staleAfterMs: 0, olderThanMs: 0 });
    await assertPostConditions();
    const afterRecovery = await snapshotMetricsAndAlerts();
    const stalePayment = await Payment.findOne({ orderId: createdBlackhole.orderId }).lean();
    assert.equal(stalePayment?.status, 'failed');
    return {
      scenario: '02-gateway-latency-blackhole',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        proxiedRequests: stack.gwProxy.state.requests,
        faultedRequests: stack.gwProxy.state.faulted,
        alertsDuringFault: duringOutage.alerts,
        alertsAfterRecovery: afterRecovery.alerts,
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
