// Booking settled money into the ledger: a payment, a refund, a dispute.
import mongoose from 'mongoose';
import { withCountedTransaction } from '../../db/transaction.js';
import * as ledgerService from '../ledgerService.js';
import { Payment } from '../../models/payment.js';
import { Refund } from '../../models/refund.js';
import { Dispute } from '../../models/dispute.js';
import * as ledgerRepo from '../../repositories/ledgerRepo.js';

/**
 * Books a payout (possibly partial) for one payment: Dr bank / Cr gateway_receivable in one transaction with the
 * running total on the payment. Replaying the same file finds the entry by its key and books nothing.
 * @param {{ _id: unknown, merchantId: unknown, settledNet?: number | null }} payment
 * @param {number} netAmount what the payment finally pays out @param {number} paid what the bank paid in this file @param {string} date
 */
export async function settle(payment, netAmount, paid, date) {
  const before = payment.settledNet ?? 0;
  const key =
    before === 0 && paid === netAmount ? `settle:${payment._id}` : `settle:${payment._id}:${date}`;
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle', async () => {
      done = false;
      const merchantId = String(payment.merchantId);
      if (await ledgerRepo.findByKey(merchantId, key, session)) return; // this file was already applied
      const settled = before + paid >= netAmount;
      const claimed = await Payment.updateOne(
        { _id: payment._id, settledAt: { $exists: false }, settledNet: before },
        { $set: { settledNet: before + paid, ...(settled ? { settledAt: new Date() } : {}) } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        merchantId,
        [
          { account: 'bank', side: 'debit', amount: paid },
          { account: 'gateway_receivable', side: 'credit', amount: paid },
        ],
        { reference: String(payment._id), idempotencyKey: key, session },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}

/**
 * Books a refund's negative settlement line: the payout shrinks by R, so gateway_receivable (negative since the
 * refund was processed) returns to zero and the bank is credited.
 * @param {{ _id: unknown, merchantId: unknown, paymentId: unknown, amount: number }} refund
 */
export async function settleRefund(refund) {
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle_refund', async () => {
      done = false;
      const claimed = await Refund.updateOne(
        { _id: refund._id, settledAt: { $exists: false } },
        { $set: { settledAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        String(refund.merchantId),
        [
          { account: 'gateway_receivable', side: 'debit', amount: refund.amount },
          { account: 'bank', side: 'credit', amount: refund.amount },
        ],
        {
          reference: String(refund.paymentId),
          idempotencyKey: `settle-refund:${refund._id}`,
          session,
        },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}

/**
 * Books a lost dispute's negative settlement line: the gateway kept the money, so gateway_receivable (credited when the
 * dispute was lost) returns to zero and the bank is credited. Mirrors settleRefund (D71).
 * @param {{ _id: unknown, merchantId: unknown, paymentId: unknown, amount: number }} dispute
 */
export async function settleDispute(dispute) {
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle_dispute', async () => {
      done = false;
      const claimed = await Dispute.updateOne(
        { _id: dispute._id, status: 'lost', settledAt: { $exists: false } },
        { $set: { settledAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        String(dispute.merchantId),
        [
          { account: 'gateway_receivable', side: 'debit', amount: dispute.amount },
          { account: 'bank', side: 'credit', amount: dispute.amount },
        ],
        {
          reference: String(dispute.paymentId),
          idempotencyKey: `settle-dispute:${dispute._id}`,
          session,
        },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}
