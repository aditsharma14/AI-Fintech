// Game-day scenario 6: clock skew on inbound webhook timestamps (-6m, +6m rejected; -4m accepted).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  assertPostConditions,
  createOrderAndPayment,
  drainWorker,
  registerAndHook,
  snapshotMetricsAndAlerts,
  startLocalStack,
} from './lib/harness.mjs';
import { SIGNATURE_HEADER, signHeader } from '../../backend/src/lib/webhookSignature.js';
import { Payment } from '../../backend/src/models/payment.js';

/** Sends a webhook signed at a skewed timestamp (`offsetMs` relative to now). */
async function sendSkewed(apiUrl, secret, gwId, offsetMs) {
  const payload = JSON.stringify({
    id: `evt_skew_${randomUUID()}`,
    type: 'payment.captured',
    data: { gatewayPaymentId: gwId, amount: 14000, currency: 'INR' },
  });
  return fetch(`${apiUrl}/api/v1/webhooks/swiftpay`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADER]: signHeader(secret, payload, Date.now() + offsetMs),
    },
    body: payload,
  });
}

/** Runs Scenario 6: verifies strict 5-minute replay window and surfaces missing rejected-webhook alert gap. */
export async function run() {
  const stack = await startLocalStack();
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-Skew-Co');
    const secret = stack.config.WEBHOOK_SECRET_SWIFTPAY;
    const { paymentRes } = await createOrderAndPayment(stack, token, 'swiftpay', 14000);
    assert.equal(paymentRes.status, 201);
    const gwId = paymentRes.data.gatewayPaymentId;

    const pastSkew = await sendSkewed(stack.apiUrl, secret, gwId, -6 * 60 * 1000);
    const futureSkew = await sendSkewed(stack.apiUrl, secret, gwId, 6 * 60 * 1000);
    assert.equal(pastSkew.status, 401);
    assert.equal(futureSkew.status, 401);
    const stillPending = await Payment.findById(paymentRes.data.id).lean();
    assert.equal(stillPending?.status, 'pending');

    // Within 5-minute tolerance (-4m) must succeed and capture once.
    const withinWindow = await sendSkewed(stack.apiUrl, secret, gwId, -4 * 60 * 1000);
    assert.equal(withinWindow.status, 200);
    await drainWorker(stack, { passes: 3, staleAfterMs: 60_000, olderThanMs: 60_000 });
    await assertPostConditions();
    const snap = await snapshotMetricsAndAlerts();
    const hasSkewAlert = snap.text.includes('aegis_webhook_signature_rejected');
    return {
      scenario: '06-clock-skew-webhooks',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        pastSkewStatus: pastSkew.status,
        futureSkewStatus: futureSkew.status,
        withinWindowStatus: withinWindow.status,
        dedicatedSkewAlertMetricPresent: hasSkewAlert,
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
