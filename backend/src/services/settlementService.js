// What a gateway outcome means for our books: each function runs inside the caller's transaction session.
import { computeFees } from '../lib/fees.js';
import { logger } from '../lib/logger.js';
import mongoose from 'mongoose';
import { ReconException } from '../models/reconException.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';
import { Payment } from '../models/payment.js';
import * as orderRepo from '../repositories/orderRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import { conflict } from '../lib/errors.js';
import * as ledgerService from './ledgerService.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {{ _id: unknown, merchantId: unknown, orderId: unknown, gateway?: string, status?: string, currency?: string, amount: number, refundedAmount?: number | null, refundPending?: number | null, captureHold?: unknown, captureOutcome?: string | null }} PaymentDoc */
/** @typedef {{ amount?: unknown, currency?: unknown }} Observed what the gateway says it charged */

/**
 * The one capture check (ADR D84): the gateway's amount and currency must equal ours. A missing value is a mismatch, not a pass.
 * @param {PaymentDoc} p @param {Observed} seen @returns {string | null} what differs, or null
 */
export function captureMismatch(p, seen) {
  if (seen.amount !== p.amount) return `amount ${String(seen.amount)} != ${p.amount}`;
  if (seen.currency !== (p.currency ?? 'INR')) {
    return `currency ${String(seen.currency)} != ${p.currency ?? 'INR'}`;
  }
  return null;
}

/**
 * A mismatched capture: the customer may have been charged, so nothing is booked and nothing expires it.
 * Opens a reconciliation exception (alerted by the open-exceptions rule) and holds a pending payment.
 * @param {PaymentDoc} p @param {string} difference @param {Observed} seen @param {Session} session
 */
export async function holdForReview(p, difference, seen, session) {
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: p.gateway ?? 'unknown',
      reason: 'capture_mismatch',
      reference: String(p._id),
      expected: p.amount,
      actual: typeof seen.amount === 'number' ? seen.amount : undefined,
      note: difference,
    },
    session,
  );
  if (p.status === 'pending') {
    await Payment.updateOne(
      { _id: p._id },
      { $set: { captureHold: { reason: 'capture_mismatch', at: new Date() } } },
      { session },
    );
  }
  logger.error(
    { paymentId: String(p._id), difference },
    'capture does not match the payment: held for review',
  );
}

/**
 * Reference every posting by payment id so the trail is searchable (see docs/ledger-postings.md).
/**
 * Books a gateway capture, but only if the gateway's own amount and currency match ours; otherwise holds it for a human.
 * @param {PaymentDoc} p @param {Session} session @param {Observed} seen @returns {Promise<'captured' | 'held'>}
 */
export async function capture(p, session, seen) {
  const difference = captureMismatch(p, seen);
  if (difference) {
    await holdForReview(p, difference, seen, session);
    return 'held';
  }
  const merchantId = String(p.merchantId);
  const id = String(p._id);
  const { fee, gst } = computeFees(p.amount);
  await transition(merchantId, id, 'captured', {
    reason: 'gateway_captured',
    session,
    ledger: [
      {
        reference: id,
        idempotencyKey: `capture:${id}`,
        lines: [
          { account: 'gateway_receivable', side: 'debit', amount: p.amount },
          { account: 'customer_clearing', side: 'credit', amount: p.amount },
        ],
      },
      {
        reference: id,
        idempotencyKey: `allocate:${id}`,
        lines: [
          { account: 'customer_clearing', side: 'debit', amount: p.amount },
          { account: 'fees_expense', side: 'debit', amount: fee },
          { account: 'gst_on_fees', side: 'debit', amount: gst },
          { account: 'merchant_balance', side: 'credit', amount: p.amount },
          { account: 'gateway_receivable', side: 'credit', amount: fee + gst },
        ],
      },
    ],
  });
  await orderRepo.markPaid(merchantId, String(p.orderId), session);
  if (p.captureHold) await clearCaptureHold(p, session);
  return 'captured';
}

/**
 * A payment that was held for a mismatch is now captured with matching facts: the hold and its exception have nothing left to say.
 * @param {PaymentDoc} p @param {Session} session
 */
async function clearCaptureHold(p, session) {
  await Payment.updateOne({ _id: p._id }, { $unset: { captureHold: '' } }, { session });
  await ReconException.updateOne(
    {
      merchantId: new mongoose.Types.ObjectId(String(p.merchantId)),
      reason: 'capture_mismatch',
      reference: String(p._id),
      status: 'open',
    },
    {
      $set: {
        status: 'resolved',
        resolvedAt: new Date(),
        outcome: 'matching_capture',
        note: 'auto: the gateway later reported a capture that matches the payment',
      },
    },
    { session },
  );
}

/**
 * A human decided a held capture did not (or will not) happen on our books: close the pending payment as expired, which frees the order,
 * and clear the hold. Books NOTHING. If the gateway later reports a matching capture, the late-capture rule books it and refunds it (D69).
 * @param {PaymentDoc} p @param {string} outcome @param {Session} session
 */
export async function releaseCaptureHold(p, outcome, session) {
  if (p.status === 'pending')
    await close(p, 'expired', `capture_hold_released:${outcome}`, session);
  await Payment.updateOne(
    { _id: p._id },
    { $unset: { captureHold: '' }, $set: { captureOutcome: outcome } },
    { session },
  );
}

/** @param {PaymentDoc} p @param {'failed' | 'expired'} to @param {string} reason @param {Session} session */
export const close = (p, to, reason, session) =>
  transition(String(p.merchantId), String(p._id), to, { reason, session });

/**
 * Opens a reconciliation exception for a refund whose gateway amount or currency differs from ours; the refund stays unsettled.
 * @param {PaymentDoc} p @param {{ refundId: string, expected: number, difference: string, seen: Observed }} what @param {Session} session
 */
async function holdRefund(p, { refundId, expected, difference, seen }, session) {
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: p.gateway ?? 'unknown',
      reason: 'refund_mismatch',
      reference: refundId,
      expected,
      actual: typeof seen.amount === 'number' ? seen.amount : undefined,
      note: difference,
    },
    session,
  );
  await refundRepo.hold(refundId, session);
  logger.error(
    { refundId, difference },
    'refund does not match what the gateway processed: held for review',
  );
}

/**
 * The gateway really made a refund we had released or seen rejected, and a person confirmed it: put the reservation back (the payment must
 * still be able to take it, so nothing goes past what was captured), then settle it through the one refund path. All in the caller's transaction.
 * @param {PaymentDoc} p @param {{ _id: unknown, amount: number, orphan?: boolean | null }} refund @param {string} gatewayRefundId @param {Session} session
 */
export async function rebookReleasedRefund(p, refund, gatewayRefundId, session) {
  const merchantId = String(p.merchantId);
  const refundId = String(refund._id);
  if (!refund.orphan) {
    const reserved = await paymentRepo.reserveRefundCapacity(
      merchantId,
      String(p._id),
      refund.amount,
      session,
    );
    if (!reserved)
      throw conflict(
        'The payment can no longer take this refund (it was refunded again, or is disputed): nothing was booked',
        'REFUND_NO_CAPACITY',
      );
  }
  await refundRepo.reopen(refundId, session);
  await ledgerService.post(
    merchantId,
    [
      {
        account: refund.orphan ? 'gateway_receivable' : 'merchant_balance',
        side: 'debit',
        amount: refund.amount,
      },
      { account: 'refunds_payable', side: 'credit', amount: refund.amount },
    ],
    { reference: String(p._id), idempotencyKey: `refund-rereserve:${refundId}`, session },
  );
  return applyRefundProcessed(p, { refundId, amount: refund.amount, gatewayRefundId }, session, {
    amount: refund.amount,
    currency: p.currency ?? 'INR',
  });
}

/**
 * Applies a gateway-confirmed refund: settles the refund, moves the payment, posts Dr refunds_payable / Cr gateway_receivable.
 * The gateway's own amount and currency (`seen`) must equal ours (ADR D85); a missing value is a mismatch. Otherwise it is held for a human.
 * @param {PaymentDoc} p @param {{ refundId: string, amount: number, gatewayRefundId: string }} refund @param {Session} session @param {Observed} seen
 * @returns {Promise<'applied' | 'already_settled' | 'held'>}
 */
export async function applyRefundProcessed(
  p,
  { refundId, amount, gatewayRefundId },
  session,
  seen,
) {
  // A refund a human already settled or released is finished: a late, odd event for it opens nothing.
  const current = await refundRepo.findById(refundId, session);
  if (current && !['pending', 'unknown'].includes(current.status)) return 'already_settled';
  const difference = captureMismatch({ ...p, amount }, seen);
  if (difference) {
    await holdRefund(p, { refundId, expected: amount, difference, seen }, session);
    return 'held';
  }
  const settled = await refundRepo.settle(refundId, 'processed', session, { gatewayRefundId });
  if (!settled) return 'already_settled';
  // A refund that was held and now settles is no longer held: its flag and its exception end in the same transaction.
  await refundRepo.clearHold(refundId, session);
  await exceptions.closeOpen(
    {
      merchantId: p.merchantId,
      reason: 'refund_mismatch',
      reference: refundId,
      outcome: 'matching_event',
      note: 'auto: the gateway later reported this refund correctly',
    },
    session,
  );
  if (settled.orphan) {
    // The payment never counted this money, so only the books move: refunds_payable -> gateway_receivable.
    await ledgerService.post(
      String(p.merchantId),
      [
        { account: 'refunds_payable', side: 'debit', amount },
        { account: 'gateway_receivable', side: 'credit', amount },
      ],
      { reference: String(p._id), idempotencyKey: `refund-settle:${refundId}`, session },
    );
    return 'applied';
  }
  const refunded = (p.refundedAmount ?? 0) + amount;
  const to = refunded === p.amount ? 'refunded' : 'partially_refunded';
  await transition(String(p.merchantId), String(p._id), to, {
    reason: `refund_processed:${refundId}`,
    session,
    patch: {
      refundedAmount: refunded,
      refundPending: Math.max(0, (p.refundPending ?? 0) - amount),
    },
    ledger: {
      reference: String(p._id),
      idempotencyKey: `refund-settle:${refundId}`,
      lines: [
        { account: 'refunds_payable', side: 'debit', amount },
        { account: 'gateway_receivable', side: 'credit', amount },
      ],
    },
  });
  return 'applied';
}
