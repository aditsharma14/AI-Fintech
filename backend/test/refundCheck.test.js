// A refund the gateway says it processed must match ours in amount and currency, on every path (ADR D85).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';
import { mapRazorpayEvent } from '../src/lib/razorpay.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A captured payment with one pending refund of 20000. */
async function withRefund() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const refund = await Refund.create({ merchantId: m.merchantId, paymentId: p.id, amount: 20000 });
  await Payment.updateOne({ _id: p.id }, { $inc: { refundPending: 20000 } });
  return { p, refund };
}
const processed = (
  /** @type {{ gatewayPaymentId: string }} */ p,
  /** @type {{ id: string }} */ refund,
  /** @type {Record<string, unknown>} */ over,
) =>
  event('refund.processed', {
    gatewayPaymentId: p.gatewayPaymentId,
    refundId: `gwr_${refund.id}`,
    reference: refund.id,
    amount: 20000,
    currency: 'INR',
    ...over,
  });
/** @param {string} id */
async function expectHeld(id) {
  expect((await Refund.findById(id).lean())?.status).not.toBe('processed');
  expect(
    (await ReconException.findOne({ reference: id, reason: 'refund_mismatch' }).lean())?.status,
  ).toBe('open');
}

describe('refund webhook check', () => {
  const bad = /** @type {const} */ ([
    ['a different amount', { amount: 5 }],
    ['another currency', { currency: 'USD' }],
    ['no currency', { currency: undefined }],
    ['no amount', { amount: undefined }],
  ]);
  for (const [label, over] of bad) {
    it(`does not settle a refund reported with ${label}`, async () => {
      const { p, refund } = await withRefund();
      await postWebhook(app, 'swiftpay', processed(p, { id: String(refund._id) }, over));
      await expectHeld(String(refund._id));
      expect((await Payment.findById(p.id))?.status).toBe('captured');
    });
  }

  it('settles a matching refund', async () => {
    const { p, refund } = await withRefund();
    await postWebhook(app, 'swiftpay', processed(p, { id: String(refund._id) }, {}));
    expect((await Refund.findById(refund._id))?.status).toBe('processed');
  });
});

describe('refund resolver check', () => {
  it('does not settle a refund the gateway reports with another amount', async () => {
    const { p, refund } = await withRefund();
    const ref = String(refund._id);
    gateway.refunds.set(ref, { refundId: `gwr_${ref}`, amount: 5 });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1 });
    void p;
    await expectHeld(ref);
  });

  it('does not settle a refund the gateway reports in another currency', async () => {
    const { refund } = await withRefund();
    const ref = String(refund._id);
    gateway.refunds.set(ref, { refundId: `gwr_${ref}`, amount: 20000, currency: 'USD' });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1 });
    await expectHeld(ref);
  });
});

describe('razorpay refund mapping', () => {
  it('carries the refund currency into the event', () => {
    const mapped = mapRazorpayEvent('evt_1', {
      event: 'refund.processed',
      payload: {
        payment: { entity: { order_id: 'order_1', amount: 50000, currency: 'INR' } },
        refund: { entity: { id: 'rfnd_1', receipt: 'r1', amount: 20000, currency: 'USD' } },
      },
    });
    expect(mapped?.data).toMatchObject({ amount: 20000, currency: 'USD' });
  });
});

describe('no path settles a refund without the check', () => {
  it('every caller of applyRefundProcessed passes what the gateway reported', () => {
    for (const f of ['services/webhook/refunds.js', 'workers/refundResolver.js']) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
      expect(src).toMatch(/applyRefundProcessed\([\s\S]*?\bseen\b/);
    }
  });
});
