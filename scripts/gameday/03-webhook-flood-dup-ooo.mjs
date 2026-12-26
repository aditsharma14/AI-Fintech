// Game-day scenario 3: webhook flood with duplicates and out-of-order delivery; assert exactly-once ledger and alert checks.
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
import { WebhookEvent } from '../../backend/src/models/webhookEvent.js';

/** Sends a signed gateway webhook event to POST /api/v1/webhooks/:gateway. */
async function postSignedWebhook(apiUrl, gateway, secret, payload) {
  const rawBody = JSON.stringify(payload);
  return fetch(`${apiUrl}/api/v1/webhooks/${gateway}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADER]: signHeader(secret, rawBody),
    },
    body: rawBody,
  });
}

/** Sends an out-of-order capture webhook while payment is still created, then verifies deferred alert. */
async function triggerDeferredWebhook(stack, token, secret) {
  stack.gwProxy.setFault('blackhole');
  const p2 = await createOrderAndPayment(stack, token, 'swiftpay', 9000);
  assert.equal(p2.paymentRes.status, 502);
  stack.gwProxy.setFault('normal');
  const p2Doc = await Payment.findOne({ orderId: p2.orderId }).lean();
  const earlyGwId = `gw_ooo_${randomUUID()}`;
  const oooEvt = {
    id: `evt_ooo_${randomUUID()}`,
    type: 'payment.captured',
    data: { gatewayPaymentId: earlyGwId, amount: 9000, currency: 'INR' },
  };
  const oooRes = await postSignedWebhook(stack.apiUrl, 'swiftpay', secret, oooEvt);
  assert.equal(oooRes.status, 200);
  await WebhookEvent.collection.updateMany(
    { status: 'deferred' },
    { $set: { createdAt: new Date(Date.now() - 360_000) } },
  );
  const duringDeferred = await snapshotMetricsAndAlerts();
  assert.equal(duringDeferred.alerts.WebhookBacklog, true, 'Expected WebhookBacklog alert');
  return { p2Doc, earlyGwId, duringDeferred };
}

/** Payment 1: the same capture arrives 12 times at once (duplicate flood); every request is answered 200. */
async function floodCapture(stack, token, secret) {
  const p1 = await createOrderAndPayment(stack, token, 'swiftpay', 18000);
  const p1Doc = await Payment.findById(p1.paymentRes.data.id).lean();
  const capEvt = {
    id: `evt_dup_${randomUUID()}`,
    type: 'payment.captured',
    data: { gatewayPaymentId: p1Doc.gatewayPaymentId, amount: 18000, currency: 'INR' },
  };
  const flood = await Promise.all(
    Array.from({ length: 12 }, () => postSignedWebhook(stack.apiUrl, 'swiftpay', secret, capEvt)),
  );
  assert.ok(flood.every((r) => r.status === 200));
  return flood;
}

/** Runs Scenario 3: Webhook flood + 5x duplicates + out-of-order capture/refund arrival. */
export async function run() {
  const stack = await startLocalStack();
  const startedAt = Date.now();
  try {
    const { token } = await registerAndHook(stack, 'GD-Webhook-Co');
    const secret = stack.config.WEBHOOK_SECRET_SWIFTPAY;

    const flood = await floodCapture(stack, token, secret);

    const { p2Doc, earlyGwId, duringDeferred } = await triggerDeferredWebhook(stack, token, secret);

    // Advance p2 to pending with that gatewayPaymentId and let retryDueEvents process the deferred webhook.
    await Payment.updateOne(
      { _id: p2Doc._id },
      { $set: { status: 'pending', gatewayPaymentId: earlyGwId } },
    );
    await WebhookEvent.updateMany({ status: 'deferred' }, { $set: { nextRetryAt: new Date(0) } });
    await drainWorker(stack, { passes: 5, staleAfterMs: 0, olderThanMs: 60_000 });
    await assertPostConditions();
    const p2After = await Payment.findById(p2Doc._id).lean();
    assert.equal(p2After?.status, 'captured');
    return {
      scenario: '03-webhook-flood-dup-ooo',
      ok: true,
      durationMs: Date.now() - startedAt,
      details: {
        duplicateRequestsSent: flood.length,
        alertsDuringDeferred: duringDeferred.alerts,
        p2FinalStatus: p2After?.status,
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
