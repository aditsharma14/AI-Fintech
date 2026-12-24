// A held refund that later settles is no longer held, and a human cannot record an outcome that contradicts what happened (audit round 3, item 2).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { AuditEntry } from '../src/models/auditEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A refund of 20000 whose gateway figure differs, so it is held; then the gateway sends the CORRECT refund.processed. */
async function heldThenSettled() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  gateway.setRefundMode('timeout_before_processing');
  const res = await request(app)
    .post(`/api/v1/payments/${p.id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount: 20000 });
  gateway.setRefundMode('ok');
  const refundId = String(res.body.data.id);
  gateway.refunds.set(refundId, { refundId: `gwr_${refundId}`, amount: 5 });
  await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
  expect((await Refund.findById(refundId))?.heldAt).toBeTruthy();
  await postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: `gwr_${refundId}`,
      reference: refundId,
      amount: 20000,
      currency: 'INR',
    }),
  );
  return { m, p, auth, refundId };
}

describe('a held refund that the gateway later reports correctly', () => {
  it('is processed, no longer held, and its exception is closed in the same step', async () => {
    const { refundId } = await heldThenSettled();
    const refund = await Refund.findById(refundId).lean();
    expect(refund?.status).toBe('processed');
    expect(refund?.heldAt).toBeFalsy();
    const ex = await ReconException.findOne({ reference: refundId, reason: 'refund_mismatch' });
    expect(ex?.status).toBe('resolved');
    expect(ex?.outcome).toBe('matching_event');
  });

  it('cannot then be "released": 409, nothing audited, nothing changed', async () => {
    const { m, p, auth, refundId } = await heldThenSettled();
    // The state an older database could be in: processed, but still flagged and open.
    await Refund.updateOne({ _id: refundId }, { $set: { heldAt: new Date() } });
    const ex = await ReconException.findOneAndUpdate(
      { reference: refundId, reason: 'refund_mismatch' },
      { $set: { status: 'open' }, $unset: { outcome: '', resolvedAt: '' } },
      { new: true },
    );
    const before = await Payment.findById(p.id).lean();
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set(auth)
      .send({ note: 'releasing it', outcome: 'release' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_ALREADY_SETTLED');
    expect((await Refund.findById(refundId))?.status).toBe('processed');
    const after = await Payment.findById(p.id).lean();
    expect(after?.refundedAmount).toBe(before?.refundedAmount);
    expect(after?.refundPending).toBe(before?.refundPending);
    expect((await ReconException.findById(ex?._id))?.status).toBe('open');
    expect(
      await AuditEntry.countDocuments({
        merchantId: m.merchantId,
        action: 'reconciliation.resolve',
      }),
    ).toBe(0);
  });
});
