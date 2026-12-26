// A payment the gateway failed, a refund the gateway made on it that we cannot book, then a late capture: the automatic full refund must not pay the same money twice.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A failed payment of 50000 with an outside refund of 20000 reported on it. */
async function failedWithOutsideRefund() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(
    app,
    'swiftpay',
    event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId }),
  );
  await postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: 'gwr_late',
      reference: 'not_ours',
      amount: 20000,
      currency: 'INR',
    }),
  );
  return { m, auth, p };
}

describe('late capture after an outside refund on a failed payment', () => {
  it('does not reserve the full refund on top of the 20000 the gateway already made', async () => {
    const c = await failedWithOutsideRefund();
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    const auto = await Refund.find({
      paymentId: c.p.id,
      orphan: true,
      status: { $in: ['pending', 'unknown'] },
    });
    expect(auto).toEqual([]);
  });

  it('keeps one review that shows both figures', async () => {
    const c = await failedWithOutsideRefund();
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    const open = await ReconException.find({ paymentId: c.p.id, status: 'open' });
    const text = open.map((e) => `${e.reason}: ${e.note}`).join(' | ');
    expect(text).toContain('500.00');
    expect(text).toContain('200.00');
  });

  it('the same holds when the outside refund was already answered "recorded elsewhere"', async () => {
    const c = await failedWithOutsideRefund();
    const [ex] = await ReconException.find({ paymentId: c.p.id, status: 'open' });
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?.id}/resolve`)
      .set(c.auth)
      .send({ note: 'done elsewhere', outcome: 'recorded_elsewhere' });
    expect(res.status).toBe(200);
    await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    const auto = await Refund.find({
      paymentId: c.p.id,
      orphan: true,
      status: { $in: ['pending', 'unknown'] },
    });
    expect(auto).toEqual([]);
  });

  it('names every outside refund with its currency, and records what happened', async () => {
    const c = await failedWithOutsideRefund();
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: c.p.gatewayPaymentId,
        refundId: 'gwr_late_2',
        reference: 'not_ours_either',
        amount: 5000,
        currency: 'INR',
      }),
    );
    const res = await postWebhook(app, 'swiftpay', capturedEvent(c.p));
    expect(res.body.data.status).toBe('processed');
    expect((await WebhookEvent.findOne({ gateway: 'swiftpay' }).sort({ _id: -1 }))?.note).toBe(
      'anomaly:capture_after_manual_refund',
    );
    const [held] = await ReconException.find({
      paymentId: c.p.id,
      reason: 'capture_after_manual_refund',
    });
    expect(held?.status).toBe('open');
    expect(held?.note).toMatch(/refunded (₹200\.00 and ₹50\.00|₹50\.00 and ₹200\.00) on this/);
  });
});
