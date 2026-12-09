// Refund rules: reserve capacity atomically, post the reservation, undo it if the gateway rejects.
import mongoose from 'mongoose';
import { badRequest, conflict, notFound, GatewayError } from '../lib/errors.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import * as ledgerService from './ledgerService.js';

/**
 * Accepts a refund request: reserves capacity, creates the refund and posts Dr merchant_balance / Cr refunds_payable,
 * all in one transaction. Capacity is claimed by a conditional update, so concurrent requests cannot over-refund.
 * @param {string} merchantId @param {string} paymentId @param {number} amount @param {string} [reason]
 */
export async function reserveRefund(merchantId, paymentId, amount, reason) {
  const session = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof refundRepo.create>> | undefined} */
    let refund;
    await session.withTransaction(async () => {
      const reserved = await paymentRepo.reserveRefundCapacity(
        merchantId,
        paymentId,
        amount,
        session,
      );
      if (!reserved) {
        const payment = await paymentRepo.findById(merchantId, paymentId, session);
        if (!payment) throw notFound('Payment not found');
        if (payment.status !== 'captured' && payment.status !== 'partially_refunded') {
          throw conflict(
            `Payment is ${payment.status} and cannot be refunded`,
            'PAYMENT_NOT_REFUNDABLE',
          );
        }
        const left = payment.amount - payment.refundedAmount - payment.refundPending;
        throw badRequest(
          `Refund exceeds refundable amount (${left} paise left)`,
          'REFUND_EXCEEDS_CAPTURED',
        );
      }
      refund = await refundRepo.create({ merchantId, paymentId, amount, reason }, session);
      await ledgerService.post(
        merchantId,
        [
          { account: 'merchant_balance', side: 'debit', amount },
          { account: 'refunds_payable', side: 'credit', amount },
        ],
        { reference: paymentId, idempotencyKey: `refund-reserve:${refund._id}`, session },
      );
    });
    if (!refund) throw new Error('refund reservation produced no refund');
    return refund;
  } finally {
    await session.endSession();
  }
}

/** @param {Awaited<ReturnType<typeof refundRepo.create>>} r */
export const refundView = (r) => ({
  id: String(r._id),
  paymentId: String(r.paymentId),
  amount: r.amount,
  status: r.status,
  reason: r.reason ?? null,
  createdAt: r.createdAt,
});

/**
 * Public entry: reserve, then ask the gateway. The payment status moves only when the gateway confirms by webhook.
 * A gateway error releases the reservation so the merchant balance and refundable amount are restored.
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient }} deps
 * @param {string} merchantId @param {string} paymentId @param {{ amount?: number, reason?: string }} input
 */
export async function requestRefund(deps, merchantId, paymentId, input) {
  const payment = await paymentRepo.findById(merchantId, paymentId);
  if (!payment) throw notFound('Payment not found');
  // No amount means "refund whatever is still refundable".
  const amount = input.amount ?? payment.amount - payment.refundedAmount - payment.refundPending;
  if (amount <= 0) throw badRequest('Nothing left to refund', 'REFUND_EXCEEDS_CAPTURED');
  const refund = await reserveRefund(merchantId, paymentId, amount, input.reason);
  try {
    await deps.gatewayClient.createRefund({
      gateway: payment.gateway,
      gatewayPaymentId: String(payment.gatewayPaymentId),
      amount,
      reference: String(refund._id),
    });
  } catch (err) {
    // Only a definite rejection proves nothing happened. A timeout may hide a processed refund, so keep the
    // reservation (money may really have left) and let the webhook or the resolver settle it.
    if (err instanceof GatewayError && err.outcome === 'rejected') {
      await cancelReservation(merchantId, String(refund._id));
      throw err;
    }
    const unknown = await refundRepo.markUnknown(String(refund._id));
    return refundView(unknown ?? refund);
  }
  return refundView(refund);
}

/**
 * Undoes a reservation when the gateway rejected the refund: reverses the posting, frees capacity.
 * @param {string} merchantId @param {string} refundId
 */
export async function cancelReservation(merchantId, refundId) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const failed = await refundRepo.settle(refundId, 'failed', session);
      if (!failed) return; // already settled by a webhook; nothing to undo
      await paymentRepo.releaseRefundCapacity(
        merchantId,
        String(failed.paymentId),
        failed.amount,
        session,
      );
      const entry = await ledgerRepo.findByKey(merchantId, `refund-reserve:${refundId}`, session);
      if (entry)
        await ledgerService.reverse(merchantId, String(entry._id), 'gateway rejected refund', {
          session,
        });
    });
  } finally {
    await session.endSession();
  }
}
