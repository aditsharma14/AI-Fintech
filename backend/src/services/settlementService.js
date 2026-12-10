// What a gateway outcome means for our books: each function runs inside the caller's transaction session.
import { computeFees } from '../lib/fees.js';
import * as orderRepo from '../repositories/orderRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as ledgerService from './ledgerService.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {{ _id: unknown, merchantId: unknown, orderId: unknown, amount: number, refundedAmount?: number | null, refundPending?: number | null }} PaymentDoc */

/**
 * Reference every posting by payment id so the trail is searchable (see docs/ledger-postings.md).
 * @param {PaymentDoc} p @param {Session} session
 */
export async function capture(p, session) {
  const merchantId = String(p.merchantId);
  const id = String(p._id);
  const { fee, gst } = computeFees(p.amount);
  const updated = await transition(merchantId, id, 'captured', {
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
  return updated;
}

/** @param {PaymentDoc} p @param {'failed' | 'expired'} to @param {string} reason @param {Session} session */
export const close = (p, to, reason, session) =>
  transition(String(p.merchantId), String(p._id), to, { reason, session });

/**
 * Applies a gateway-confirmed refund: settles the refund, moves the payment, posts Dr refunds_payable / Cr gateway_receivable.
 * @param {PaymentDoc} p @param {{ refundId: string, amount: number, gatewayRefundId: string }} refund @param {Session} session
 * @returns {Promise<'applied' | 'already_settled'>}
 */
export async function applyRefundProcessed(p, { refundId, amount, gatewayRefundId }, session) {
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
