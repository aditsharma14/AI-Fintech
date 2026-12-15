// The investigation bundle and the service around it, called directly: what each section contains, how the refund subject is
// resolved, what is refused, and how a decision is recorded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { ReconException } from '../src/models/reconException.js';
import { Investigation } from '../src/models/investigation.js';
import * as refundService from '../src/services/refundService.js';
import * as service from '../src/services/investigationService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const report = (/** @type {string} */ action) => ({
  report: { rootCause: 'because', summary: 'so', evidence: [], proposal: { action, reason: 'r' } },
  trace: [{ step: 1 }],
  steps: 2,
});
const unknownId = () => String(new mongoose.Types.ObjectId());

async function richPayment() {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, 10000);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  const refund = await refundService.requestRefund(
    { gatewayClient: fakeGateway() },
    m.merchantId,
    payment.id,
    { amount: 3000 },
  );
  await ReconException.create({
    merchantId: m.merchantId,
    gateway: 'swiftpay',
    date: '2026-12-01',
    reason: 'amount_mismatch',
    reference: payment.id,
    expected: 10000,
    actual: 9000,
  });
  return { m, payment, refund };
}

describe('buildBundle', () => {
  it('describes the payment with every related record, ids as strings and ages as whole seconds', async () => {
    const { m, payment, refund } = await richPayment();
    const b = await service.buildBundle(m.merchantId, 'payment', payment.id);
    expect(b.subject).toEqual({ type: 'payment', id: payment.id });
    expect(b.payment).toMatchObject({
      id: payment.id,
      status: b.payment.status,
      amount: 10000,
      gateway: 'swiftpay',
      gatewayPaymentId: payment.gatewayPaymentId,
    });
    expect(Number.isInteger(b.payment.ageSeconds) && b.payment.ageSeconds >= 0).toBe(true);
    expect(b.payment.history.map((h) => `${h.from}>${h.to}`)).toContain('pending>captured');
    expect(b.refunds).toEqual([
      expect.objectContaining({ id: refund.id, amount: 3000, status: expect.any(String) }),
    ]);
    expect(b.ledgerEntries.length).toBeGreaterThanOrEqual(2);
    expect(b.ledgerEntries[0]).toEqual({ id: expect.any(String), key: expect.anything() });
    expect(b.webhookEvents[0]).toMatchObject({
      type: 'payment.captured',
      status: 'processed',
      note: null,
    });
    expect(b.webhookEvents[0].attempts).toBeGreaterThan(0);
    expect(b.deliveries).toEqual(expect.any(Array));
    expect(b.reconExceptions).toEqual([
      expect.objectContaining({
        reason: 'amount_mismatch',
        status: 'open',
        expected: 10000,
        actual: 9000,
      }),
    ]);
    expect(b.gatewayCommands.length).toBeGreaterThan(0);
    expect(b.gatewayCommands[0]).toMatchObject({
      type: expect.any(String),
      status: expect.any(String),
    });
    expect(JSON.stringify(b)).not.toContain('rawBody');
  });

  it('lists every citable id, and a refund subject resolves to its payment', async () => {
    const { m, payment, refund } = await richPayment();
    const b = await service.buildBundle(m.merchantId, 'refund', refund.id);
    expect(b.payment.id).toBe(payment.id);
    expect(b.subject).toEqual({ type: 'refund', id: refund.id });
    const ids = service.bundleIds(b);
    expect(ids.has(payment.id)).toBe(true);
    expect(ids.has(refund.id)).toBe(true);
    for (const e of b.ledgerEntries) expect(ids.has(e.id)).toBe(true);
    for (const w of b.webhookEvents) expect(ids.has(w.id)).toBe(true);
    for (const x of b.reconExceptions) expect(ids.has(x.id)).toBe(true);
    for (const c of b.gatewayCommands) expect(ids.has(c.id)).toBe(true);
  });

  it('refuses what is not this merchant’s or does not exist', async () => {
    const mine = await richPayment();
    const other = await registerMerchant(app);
    await expect(
      service.buildBundle(other.merchantId, 'payment', mine.payment.id),
    ).rejects.toMatchObject({ status: 404, message: 'Payment not found' });
    await expect(
      service.buildBundle(other.merchantId, 'refund', mine.refund.id),
    ).rejects.toMatchObject({ status: 404, message: 'Refund not found' });
    await expect(
      service.buildBundle(mine.m.merchantId, 'refund', unknownId()),
    ).rejects.toMatchObject({ status: 404, message: 'Refund not found' });
  });

  it('a payment that never reached the gateway has no webhook section to look up', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 5000);
    await mongoose
      .model('Payment')
      .updateOne({ _id: payment.id }, { $unset: { gatewayPaymentId: 1 } });
    const b = await service.buildBundle(m.merchantId, 'payment', payment.id);
    expect(b.payment.gatewayPaymentId).toBeNull();
    expect(b.webhookEvents).toEqual([]);
  });
});

describe('investigate, list, decide', () => {
  it('is 503 without an answer, stores a proposal, and marks "none" when nothing is proposed', async () => {
    const { m, payment } = await richPayment();
    await expect(
      service.investigate(
        { score: async () => /** @type {any} */ ({}) },
        m.merchantId,
        'payment',
        payment.id,
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: 'INVESTIGATOR_UNAVAILABLE',
      message: 'The investigator is unavailable right now',
    });
    const proposed = await service.investigate(
      /** @type {any} */ ({ investigate: async () => report('resend_refund') }),
      m.merchantId,
      'payment',
      payment.id,
    );
    expect(proposed).toMatchObject({
      status: 'proposed',
      steps: 2,
      paymentId: payment.id,
      rootCause: 'because',
    });
    const none = await service.investigate(
      /** @type {any} */ ({ investigate: async () => report('none') }),
      m.merchantId,
      'payment',
      payment.id,
    );
    expect(none.status).toBe('none');
    const listed = await service.list(m.merchantId);
    expect(listed.map((x) => String(x._id))).toEqual([String(none._id), String(proposed._id)]);
  });

  it('records a decision once, ignores bad ids and other merchants', async () => {
    const { m, payment } = await richPayment();
    const inv = await service.investigate(
      /** @type {any} */ ({ investigate: async () => report('resend_refund') }),
      m.merchantId,
      'payment',
      payment.id,
    );
    const id = String(inv._id);
    const userId = unknownId();
    expect(
      await service.decide(m.merchantId, 'not-an-id', { decision: 'approved', userId }),
    ).toBeNull();
    expect(await service.decide(unknownId(), id, { decision: 'approved', userId })).toBeNull();
    const done = await service.decide(m.merchantId, id, {
      decision: 'approved',
      userId,
      note: 'ok',
    });
    expect(done).toMatchObject({ status: 'approved', note: 'ok' });
    expect(String(done?.decidedBy)).toBe(userId);
    expect(done?.decidedAt).toBeInstanceOf(Date);
    expect(await service.decide(m.merchantId, id, { decision: 'rejected', userId })).toBeNull();
    expect((await Investigation.findById(id))?.status).toBe('approved');
  });
});
