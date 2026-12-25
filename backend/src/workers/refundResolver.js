// Refund resolver: settles refunds whose gateway outcome is unknown or whose request never got an answer (crash window).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { GatewayError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import { cancelReservation } from '../services/refundService.js';
import { recordOutcome } from '../services/gatewayCommands.js';
import * as settlement from '../services/settlementService.js';

const STALE_AFTER_MS = 30 * 1000;

/**
 * Asks the gateway about each stale refund by OUR reference: processed -> book it; not found -> re-send with the same
 * reference (the gateway dedupes); definitely rejected -> release the reservation; anything unclear -> try next pass.
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient, staleAfterMs?: number, limit?: number }} deps
 */
export async function resolveRefunds(deps) {
  const stale = new Date(Date.now() - (deps.staleAfterMs ?? STALE_AFTER_MS));
  const summary = { checked: 0, settled: 0, resent: 0, cancelled: 0 };
  for (const refund of await refundRepo.listUnsettled(stale, deps.limit ?? 50)) {
    summary.checked += 1;
    const payment = await paymentRepo.findByIdAnyMerchant(String(refund.paymentId));
    if (!payment?.gatewayPaymentId) continue;
    const result = await resolveOne(deps.gatewayClient, refund, payment);
    if (result) summary[result] += 1;
  }
  return summary;
}

/**
 * @param {import('../lib/gatewayClient.js').GatewayClient} gatewayClient
 * @param {InstanceType<typeof import('../models/refund.js').Refund>} refund
 * @param {InstanceType<typeof import('../models/payment.js').Payment>} payment
 * @returns {Promise<'settled' | 'resent' | 'cancelled' | undefined>}
 */
async function resolveOne(gatewayClient, refund, payment) {
  const refundId = String(refund._id);
  try {
    const known = await gatewayClient.getRefundStatus({
      gateway: payment.gateway,
      reference: refundId,
    });
    if (known.status === 'processed') {
      const seen = { amount: known.amount, currency: known.currency };
      return (await applyProcessed(refundId, known.refundId ?? refundId, seen))
        ? 'settled'
        : undefined;
    }
    await gatewayClient.createRefund({
      gateway: payment.gateway,
      gatewayPaymentId: String(payment.gatewayPaymentId),
      amount: refund.amount,
      reference: refundId,
    });
    await recordOutcome('create_refund', refundId, 'sent');
    await refundRepo.touch(refundId); // the processed answer is picked up on the next pass or by the webhook
    return 'resent';
  } catch (err) {
    if (err instanceof GatewayError && err.outcome === 'rejected') {
      await cancelReservation(String(refund.merchantId), refundId);
      return 'cancelled';
    }
    await refundRepo.markUnknown(refundId);
    await refundRepo.touch(refundId);
    logger.warn({ refundId }, 'refund still unresolved'); // stays reserved; retried next pass
    return undefined;
  }
}

/**
 * @param {string} refundId
 * @param {string} gatewayRefundId
 * @param {{ amount?: unknown, currency?: unknown }} seen what the gateway says it refunded
 */
async function applyProcessed(refundId, gatewayRefundId, seen) {
  const session = await mongoose.startSession();
  try {
    let applied = false;
    await withCountedTransaction(session, 'refund_resolve', async () => {
      applied = false;
      const refund = await refundRepo.findById(refundId, session);
      if (!refund || !['pending', 'unknown'].includes(refund.status)) return; // a webhook beat us to it
      const payment = await paymentRepo.findByIdAnyMerchant(String(refund.paymentId), session);
      if (!payment) return;
      applied =
        (await settlement.applyRefundProcessed(
          payment,
          { refundId, amount: refund.amount, gatewayRefundId },
          session,
          seen,
        )) === 'applied';
      if (applied) await settlement.answerReviewsFor(payment, gatewayRefundId, session);
    });
    return applied;
  } finally {
    await session.endSession();
  }
}
