// Settlement service: the exact audit trail of a capture and of a refund (history reasons, posting keys, refund bookkeeping).
// Written from Stryker survivors (docs/sde3/mutation.md): each assertion pins a value that mutants could blank without a test noticing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import * as refundService from '../src/services/refundService.js';
import * as settlement from '../src/services/settlementService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function captured(amount = 10000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  return { merchantId: m.merchantId, paymentId: payment.id };
}

/** Applies a processed refund the way the webhook and resolver do: inside a transaction, on a fresh read of the payment. */
async function applyProcessed(
  /** @type {string} */ paymentId,
  /** @type {{ refundId: string, amount: number, gatewayRefundId: string }} */ refund,
) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const p = await Payment.findById(paymentId).session(session);
      return settlement.applyRefundProcessed(/** @type {any} */ (p), refund, session, {
        amount: refund.amount,
        currency: 'INR',
      });
    });
  } finally {
    await session.endSession();
  }
}

describe('capture trail', () => {
  it('records why the payment moved and posts the two entries under their keys', async () => {
    const { paymentId } = await captured(10000);
    const p = /** @type {any} */ (await Payment.findById(paymentId).lean());
    expect(p.history.at(-1)).toMatchObject({ to: 'captured', reason: 'gateway_captured' });
    const keys = (await JournalEntry.find({ reference: paymentId }).lean()).map(
      (e) => e.idempotencyKey,
    );
    expect(keys).toEqual(expect.arrayContaining([`capture:${paymentId}`, `allocate:${paymentId}`]));
  });
});

describe('applyRefundProcessed', () => {
  it('settles one of two pending refunds: keeps the other pending, stores the gateway id, names the reason and key', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r1 = await refundService.reserveRefund(merchantId, paymentId, 3000, 'one');
    const r2 = await refundService.reserveRefund(merchantId, paymentId, 2000, 'two');
    const result = await applyProcessed(paymentId, {
      refundId: String(r1._id),
      amount: 3000,
      gatewayRefundId: 'gwr_one',
    });
    expect(result).toBe('applied');
    const p = /** @type {any} */ (await Payment.findById(paymentId).lean());
    expect(p).toMatchObject({
      status: 'partially_refunded',
      refundedAmount: 3000,
      refundPending: 2000,
    });
    expect(p.history.at(-1).reason).toBe(`refund_processed:${r1._id}`);
    expect((await Refund.findById(r1._id).lean())?.gatewayRefundId).toBe('gwr_one');
    const entry = await JournalEntry.findOne({ idempotencyKey: `refund-settle:${r1._id}` }).lean();
    expect(entry?.reference).toBe(paymentId);
    expect(String(r2._id)).not.toBe(String(r1._id));
  });

  it('a second delivery of the same refund is "already_settled" and changes nothing', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    const refund = { refundId: String(r._id), amount: 4000, gatewayRefundId: 'gwr_x' };
    expect(await applyProcessed(paymentId, refund)).toBe('applied');
    expect(await applyProcessed(paymentId, refund)).toBe('already_settled');
    const p = /** @type {any} */ (await Payment.findById(paymentId).lean());
    expect(p.refundedAmount).toBe(4000);
  });

  it('refunding everything ends in "refunded" with nothing pending', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 10000, 'all');
    await applyProcessed(paymentId, {
      refundId: String(r._id),
      amount: 10000,
      gatewayRefundId: 'gwr_all',
    });
    expect(await Payment.findById(paymentId).lean()).toMatchObject({
      status: 'refunded',
      refundedAmount: 10000,
      refundPending: 0,
    });
  });
});

describe('applyRefundProcessed, orphan refund (duplicate capture on an already paid order)', () => {
  /** Books the money received and an orphan refund in one transaction, as the webhook path does for a late duplicate capture. */
  async function orphanRefund(/** @type {string} */ paymentId) {
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(async () => {
        const p = /** @type {any} */ (await Payment.findById(paymentId).session(session));
        await refundService.reserveOrphanRefundIn(session, p);
      });
    } finally {
      await session.endSession();
    }
  }

  it('moves only the books: payment untouched, posting keyed by the refund, second delivery already_settled', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 7000);
    await orphanRefund(payment.id);
    const refund = /** @type {any} */ (
      await Refund.findOne({ paymentId: payment.id, orphan: true }).lean()
    );
    expect(refund).toBeTruthy();
    const before = /** @type {any} */ (await Payment.findById(payment.id).lean());

    const args = { refundId: String(refund._id), amount: 7000, gatewayRefundId: 'gwr_orphan' };
    expect(await applyProcessed(payment.id, args)).toBe('applied');

    const after = /** @type {any} */ (await Payment.findById(payment.id).lean());
    expect(after.status).toBe(before.status);
    expect(after.refundedAmount ?? 0).toBe(before.refundedAmount ?? 0);
    const entry = /** @type {any} */ (
      await JournalEntry.findOne({ idempotencyKey: `refund-settle:${refund._id}` }).lean()
    );
    expect(entry.reference).toBe(payment.id);
    expect(entry.lines.map((/** @type {any} */ l) => [l.account, l.side, l.amount])).toEqual([
      ['refunds_payable', 'debit', 7000],
      ['gateway_receivable', 'credit', 7000],
    ]);
    expect(await applyProcessed(payment.id, args)).toBe('already_settled');
  });
});
