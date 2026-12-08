// Refund rules: reserve capacity atomically, post the reservation, undo it if the gateway rejects.
import mongoose from 'mongoose';
import { badRequest, conflict, notFound } from '../lib/errors.js';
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
