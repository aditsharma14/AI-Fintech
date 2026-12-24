// Pins the details of the settlement holds: what the exception records, what is logged, what rolls back with the transaction (kills mutants in settlementService, audit round 2).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { pendingPayment } from './helpers/webhooks.js';
import * as settlement from '../src/services/settlementService.js';
import { logger } from '../src/lib/logger.js';
import { Payment } from '../src/models/payment.js';
import { ReconException } from '../src/models/reconException.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** A pending payment, as the plain document the service functions take. */
async function pending() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 50000);
  const doc = await Payment.findById(p.id).lean();
  return { m, p, doc: /** @type {NonNullable<typeof doc>} */ (doc) };
}
/** Runs `fn` in a transaction that is then rolled back. @param {(s: import('mongoose').ClientSession) => Promise<unknown>} fn */
async function rolledBack(fn) {
  const session = await mongoose.startSession();
  await session
    .withTransaction(async () => {
      await fn(session);
      throw new Error('roll back');
    })
    .catch(() => undefined);
  await session.endSession();
}

describe('captureMismatch', () => {
  it('names the currency that differs, and treats a payment with no currency as INR', () => {
    expect(
      settlement.captureMismatch(
        { _id: 1, merchantId: 1, orderId: 1, amount: 5 },
        { amount: 5, currency: 'USD' },
      ),
    ).toBe('currency USD != INR');
    expect(
      settlement.captureMismatch(
        { _id: 1, merchantId: 1, orderId: 1, amount: 5 },
        { amount: 5, currency: 'INR' },
      ),
    ).toBeNull();
  });
});

describe('holdForReview', () => {
  it('records what differs on the exception and on the payment, and logs it', async () => {
    const { doc } = await pending();
    const spy = vi.spyOn(logger, 'error');
    await settlement.holdForReview(
      { ...doc, gateway: undefined },
      'amount 100 != 50000',
      { amount: 100 },
      /** @type {any} */ (null),
    );
    const ex = await ReconException.findOne({
      reference: String(doc._id),
      reason: 'capture_mismatch',
    }).lean();
    expect(ex).toMatchObject({
      gateway: 'unknown',
      expected: 50000,
      actual: 100,
      note: 'amount 100 != 50000',
      status: 'open',
    });
    const row = await Payment.findById(doc._id).lean();
    expect(row?.captureHold?.reason).toBe('capture_mismatch');
    expect(row?.captureHold?.at).toBeInstanceOf(Date);
    expect(spy).toHaveBeenCalledWith(
      { paymentId: String(doc._id), difference: 'amount 100 != 50000' },
      'capture does not match the payment: held for review',
    );
    spy.mockRestore();
  });

  it('records no amount when the gateway sent none', async () => {
    const { doc } = await pending();
    await settlement.holdForReview(
      doc,
      'amount undefined != 50000',
      { amount: '100' },
      /** @type {any} */ (null),
    );
    const ex = await ReconException.findOne({ reference: String(doc._id) }).lean();
    expect(ex?.actual).toBeUndefined();
  });

  it('puts no hold on a payment that is no longer pending', async () => {
    const { doc } = await pending();
    await settlement.holdForReview(
      { ...doc, status: 'captured' },
      'x',
      { amount: 1 },
      /** @type {any} */ (null),
    );
    expect((await Payment.findById(doc._id).lean())?.captureHold).toBeUndefined();
    expect(await ReconException.countDocuments({ reference: String(doc._id) })).toBe(1);
  });

  it('writes the hold inside the caller transaction, so a rollback leaves no hold', async () => {
    const { doc } = await pending();
    await rolledBack((s) => settlement.holdForReview(doc, 'x', { amount: 1 }, s));
    expect((await Payment.findById(doc._id).lean())?.captureHold).toBeUndefined();
    expect(await ReconException.countDocuments({ reference: String(doc._id) })).toBe(0);
  });
});

describe('releaseCaptureHold', () => {
  it('closes only a pending payment, with the outcome as the reason, and clears the hold in the same transaction', async () => {
    const { doc } = await pending();
    await settlement.holdForReview(doc, 'x', { amount: 1 }, /** @type {any} */ (null));
    const held = await Payment.findById(doc._id).lean();
    await rolledBack((s) =>
      settlement.releaseCaptureHold(/** @type {any} */ (held), 'not_charged', s),
    );
    const again = await Payment.findById(doc._id).lean();
    expect(again?.status).toBe('pending');
    expect(again?.captureHold).toBeTruthy();

    await settlement.releaseCaptureHold(
      /** @type {any} */ (held),
      'not_charged',
      /** @type {any} */ (null),
    );
    const done = await Payment.findById(doc._id).lean();
    expect(done?.status).toBe('expired');
    expect(done?.captureHold).toBeUndefined();
    expect(done?.history?.at(-1)?.reason).toBe('capture_hold_released:not_charged');
  });

  it('does not change the status of a payment that is not pending', async () => {
    const { doc } = await pending();
    await Payment.updateOne({ _id: doc._id }, { $set: { status: 'captured' } });
    await settlement.releaseCaptureHold(
      { ...doc, status: 'captured' },
      'not_charged',
      /** @type {any} */ (null),
    );
    expect((await Payment.findById(doc._id).lean())?.status).toBe('captured');
  });
});

describe('a matching capture of a held payment', () => {
  it('clears only that payment hold and closes only its exception, with a note and a time', async () => {
    const a = await pending();
    const b = await pending();
    for (const x of [a, b])
      await settlement.holdForReview(x.doc, 'x', { amount: 1 }, /** @type {any} */ (null));
    const held = await Payment.findById(a.doc._id).lean();
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await settlement.capture(/** @type {any} */ (held), session, {
        amount: 50000,
        currency: 'INR',
      });
    });
    await session.endSession();
    expect((await Payment.findById(b.doc._id).lean())?.captureHold).toBeTruthy();
    const closed = await ReconException.findOne({ reference: String(a.doc._id) }).lean();
    expect(closed?.status).toBe('resolved');
    expect(closed?.note).toBe(
      'auto: the gateway later reported a capture that matches the payment',
    );
    expect(closed?.resolvedAt).toBeInstanceOf(Date);
    expect((await ReconException.findOne({ reference: String(b.doc._id) }).lean())?.status).toBe(
      'open',
    );
  });

  it('returns what happened', async () => {
    const { doc } = await pending();
    expect(
      await settlement.capture(doc, /** @type {any} */ (null), { amount: 1, currency: 'INR' }),
    ).toBe('held');
  });
});

describe('applyRefundProcessed', () => {
  it('holds a refund that differs: records the amounts, logs it, and says so', async () => {
    const { doc } = await pending();
    const refundId = String(new mongoose.Types.ObjectId());
    const spy = vi.spyOn(logger, 'error');
    const result = await settlement.applyRefundProcessed(
      { ...doc, gateway: undefined },
      { refundId, amount: 20000, gatewayRefundId: 'rf_x' },
      /** @type {any} */ (null),
      { amount: 100, currency: 'INR' },
    );
    expect(result).toBe('held');
    const ex = await ReconException.findOne({
      reference: refundId,
      reason: 'refund_mismatch',
    }).lean();
    expect(ex).toMatchObject({
      gateway: 'unknown',
      expected: 20000,
      actual: 100,
      note: 'the gateway refunded ₹1.00 and we asked for ₹200.00',
    });
    expect(spy).toHaveBeenCalledWith(
      { refundId, difference: 'amount 100 != 20000' },
      'refund does not match what the gateway processed: held for review',
    );
    spy.mockRestore();
  });

  it('records no amount when the gateway sent none', async () => {
    const { doc } = await pending();
    const refundId = String(new mongoose.Types.ObjectId());
    await settlement.applyRefundProcessed(
      doc,
      { refundId, amount: 20000, gatewayRefundId: 'rf_y' },
      /** @type {any} */ (null),
      { amount: '5', currency: 'INR' },
    );
    expect((await ReconException.findOne({ reference: refundId }).lean())?.actual).toBeUndefined();
  });

  it('says a refund nobody can settle is already settled', async () => {
    const { doc } = await pending();
    const refundId = String(new mongoose.Types.ObjectId());
    const result = await settlement.applyRefundProcessed(
      doc,
      { refundId, amount: 20000, gatewayRefundId: 'rf_z' },
      /** @type {any} */ (null),
      { amount: 20000, currency: 'INR' },
    );
    expect(result).toBe('already_settled');
  });
});
