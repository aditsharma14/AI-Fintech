// What a gateway outcome means for our books: each function runs inside the caller's transaction session.
import { computeFees } from '../lib/fees.js';
import { logger } from '../lib/logger.js';
import { ReconException } from '../models/reconException.js';
import { Payment } from '../models/payment.js';
import * as orderRepo from '../repositories/orderRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as ledgerService from './ledgerService.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {{ _id: unknown, merchantId: unknown, orderId: unknown, gateway?: string, status?: string, currency?: string, amount: number, refundedAmount?: number | null, refundPending?: number | null }} PaymentDoc */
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
  const date = new Date().toISOString().slice(0, 10);
  await ReconException.updateOne(
    { gateway: p.gateway ?? 'unknown', date, reason: 'capture_mismatch', reference: String(p._id) },
    {
      $setOnInsert: {
        merchantId: p.merchantId,
        expected: p.amount,
        actual: typeof seen.amount === 'number' ? seen.amount : undefined,
        note: difference,
      },
    },
    { upsert: true, session },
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
  return 'captured';
}

/** @param {PaymentDoc} p @param {'failed' | 'expired'} to @param {string} reason @param {Session} session */
export const close = (p, to, reason, session) =>
  transition(String(p.merchantId), String(p._id), to, { reason, session });

/**
 * Opens a reconciliation exception for a refund whose gateway amount or currency differs from ours; the refund stays unsettled.
 * @param {PaymentDoc} p @param {{ refundId: string, expected: number, difference: string, seen: Observed }} what @param {Session} session
 */
async function holdRefund(p, { refundId, expected, difference, seen }, session) {
  const date = new Date().toISOString().slice(0, 10);
  await ReconException.updateOne(
    { gateway: p.gateway ?? 'unknown', date, reason: 'refund_mismatch', reference: refundId },
    {
      $setOnInsert: {
        merchantId: p.merchantId,
        expected,
        actual: typeof seen.amount === 'number' ? seen.amount : undefined,
        note: difference,
      },
    },
    { upsert: true, session },
  );
  logger.error(
    { refundId, difference },
    'refund does not match what the gateway processed: held for review',
  );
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
  const difference = captureMismatch({ ...p, amount }, seen);
  if (difference) {
    await holdRefund(p, { refundId, expected: amount, difference, seen }, session);
    return 'held';
  }
  const settled = await refundRepo.settle(refundId, 'processed', session, { gatewayRefundId });
  if (!settled) return 'already_settled';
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
