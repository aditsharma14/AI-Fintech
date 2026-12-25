// Refund rules: reserve capacity atomically, post the reservation, undo it if the gateway rejects.
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { badRequest, conflict, notFound, GatewayError } from '../lib/errors.js';
import { refundableOf } from '../lib/refundable.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import * as ledgerService from './ledgerService.js';
import * as commands from './gatewayCommands.js';
import { assertActorActive } from './actorGuard.js';

/** Why refunds on a payment are stopped, said by the real reason (the review is on the Reconciliation page). */
const STOPPED_BY = /** @type {Record<string, string>} */ ({
  dispute_anomaly:
    'A dispute on this payment needs review before it can be refunded (see Reconciliation)',
  refund_mismatch:
    'Refunds on this payment are stopped: a refund the gateway made at other figures than we asked needs review (see Reconciliation)',
  refund_unknown:
    'Refunds on this payment are stopped: a refund the gateway made that none of ours match needs review (see Reconciliation)',
  refund_after_release:
    'Refunds on this payment are stopped: a refund we had released that the gateway confirmed needs review (see Reconciliation)',
  refund_repeated:
    'Refunds on this payment are stopped: a second refund the gateway reported needs review (see Reconciliation)',
});

/**
 * Accepts a refund request: reserves capacity, creates the refund and posts Dr merchant_balance / Cr refunds_payable,
 * all in one transaction. Capacity is claimed by a conditional update, so concurrent requests cannot over-refund.
 * @param {string} merchantId @param {string} paymentId @param {number} amount @param {string} [reason]
 */
export const reserveRefund = (merchantId, paymentId, amount, reason) =>
  reserveRefundFor(merchantId, paymentId, { amount, reason });

/**
 * Same, on behalf of an actor who is re-checked inside the transaction (D74).
 * @param {string} merchantId @param {string} paymentId
 * @param {{ amount: number, reason?: string, actor?: import('./actorGuard.js').Actor }} input
 */
export async function reserveRefundFor(merchantId, paymentId, { amount, reason, actor }) {
  const session = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof refundRepo.create>> | undefined} */
    let refund;
    await withCountedTransaction(session, 'refund_reserve', async () => {
      if (actor) await assertActorActive(actor, session);
      // A dispute event we could not book is waiting for a human; refunding on top of it could pay out money the dispute holds.
      // Checked here, in the reservation's own transaction, and the event writes the same payment document, so the two cannot both pass.
      const stopped = await exceptions.blockingReason(merchantId, paymentId, session);
      if (stopped)
        throw conflict(STOPPED_BY[stopped] ?? STOPPED_BY.dispute_anomaly, 'PAYMENT_UNDER_REVIEW');
      refund = await reserveRefundIn(session, merchantId, paymentId, { amount, reason });
    });
    if (!refund) throw new Error('refund reservation produced no refund');
    return refund;
  } finally {
    await session.endSession();
  }
}

/**
 * The reservation steps, run inside a transaction the caller owns (so a webhook can capture and reserve atomically).
 * @param {import('mongoose').ClientSession} session
 * @param {string} merchantId @param {string} paymentId @param {{ amount: number, reason?: string }} refund
 */
export async function reserveRefundIn(session, merchantId, paymentId, { amount, reason }) {
  const reserved = await paymentRepo.reserveRefundCapacity(merchantId, paymentId, amount, session);
  if (!reserved) {
    const payment = await paymentRepo.findById(merchantId, paymentId, session);
    if (!payment) throw notFound('Payment not found');
    if (payment.status !== 'captured' && payment.status !== 'partially_refunded') {
      throw conflict(
        `Payment is ${payment.status} and cannot be refunded`,
        'PAYMENT_NOT_REFUNDABLE',
      );
    }
    const left =
      payment.amount -
      payment.refundedAmount -
      payment.refundPending -
      (payment.disputedAmount ?? 0);
    throw badRequest(
      `Refund exceeds refundable amount (${left} paise left)`,
      'REFUND_EXCEEDS_CAPTURED',
    );
  }
  const refund = await refundRepo.create({ merchantId, paymentId, amount, reason }, session);
  await commands.recordIntent(session, {
    type: 'create_refund',
    merchantId,
    aggregateId: String(refund._id),
    gateway: reserved.gateway,
  });
  await ledgerService.post(
    merchantId,
    [
      { account: 'merchant_balance', side: 'debit', amount },
      { account: 'refunds_payable', side: 'credit', amount },
    ],
    { reference: paymentId, idempotencyKey: `refund-reserve:${refund._id}`, session },
  );
  return refund;
}

/**
 * A capture arrived for a payment that is already failed/expired while another payment paid the order: the customer was
 * charged twice. Books the money received (Dr gateway_receivable / Cr refunds_payable) and a pending full refund, in the
 * caller's transaction. The payment keeps its terminal status; the resolver sends the refund through the normal path (D21).
 * @param {import('mongoose').ClientSession} session
 * @param {{ _id: unknown, merchantId: unknown, amount: number, gateway: string }} payment
 * @param {string} [reason]
 */
export async function reserveOrphanRefundIn(
  session,
  payment,
  reason = 'auto: duplicate capture on paid order',
) {
  const merchantId = String(payment.merchantId);
  const paymentId = String(payment._id);
  // A second event id for the same capture must not refund twice (a unique partial index backs this up).
  const existing = await refundRepo.findOrphanFor(merchantId, paymentId, session);
  if (existing) return existing;
  const refund = await refundRepo.create(
    {
      merchantId,
      paymentId,
      amount: payment.amount,
      reason,
      orphan: true,
    },
    session,
  );
  await commands.recordIntent(session, {
    type: 'create_refund',
    merchantId,
    aggregateId: String(refund._id),
    gateway: payment.gateway,
  });
  await ledgerService.post(
    merchantId,
    [
      { account: 'gateway_receivable', side: 'debit', amount: payment.amount },
      { account: 'refunds_payable', side: 'credit', amount: payment.amount },
    ],
    { reference: paymentId, idempotencyKey: `refund-reserve:${refund._id}`, session },
  );
  return refund;
}

/** @param {Awaited<ReturnType<typeof refundRepo.create>>} r */
// Stryker disable next-line ArrowFunction: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by refundUnit.test.js (checked by hand-mutating it, D63)
export const refundView = (r) => ({
  id: String(r._id),
  paymentId: String(r.paymentId),
  amount: r.amount,
  status: r.status,
  reason: r.reason ?? null,
  held: Boolean(r.heldAt),
  createdAt: r.createdAt,
});

/**
 * Public entry: reserve, then ask the gateway. The payment status moves only when the gateway confirms by webhook.
 * A gateway error releases the reservation so the merchant balance and refundable amount are restored.
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient }} deps
 * @param {string} merchantId @param {string} paymentId
 * @param {{ amount?: number, reason?: string, actor?: import('./actorGuard.js').Actor }} input `actor` is re-checked in the transaction
 */
export async function requestRefund(deps, merchantId, paymentId, input) {
  const payment = await paymentRepo.findById(merchantId, paymentId);
  if (!payment) throw notFound('Payment not found');
  // No amount means "refund whatever is still refundable".
  const amount = input.amount ?? refundableOf(payment);
  if (amount <= 0) throw badRequest('Nothing left to refund', 'REFUND_EXCEEDS_CAPTURED');
  const refund = await reserveRefundFor(merchantId, paymentId, {
    amount,
    reason: input.reason,
    actor: input.actor,
  });
  try {
    const sent = await deps.gatewayClient.createRefund({
      gateway: payment.gateway,
      gatewayPaymentId: String(payment.gatewayPaymentId),
      amount,
      reference: String(refund._id),
    });
    if (sent.refundId)
      await refundRepo.noteGatewayId(String(refund._id), payment.gateway, sent.refundId);
  } catch (err) {
    // Only a definite rejection proves nothing happened. A timeout may hide a processed refund, so keep the
    // reservation (money may really have left) and let the webhook or the resolver settle it.
    if (err instanceof GatewayError && err.outcome === 'rejected') {
      await cancelReservation(merchantId, String(refund._id));
      throw err;
    }
    // Anything that is not a gateway answer (a crash, a bug) leaves the refund pending: the reconciler picks it up by reference.
    if (!(err instanceof GatewayError)) throw err;
    const unknown = await refundRepo.markUnknown(String(refund._id));
    await commands.recordOutcome('create_refund', String(refund._id), 'unknown');
    return refundView(unknown ?? refund);
  }
  await commands.recordOutcome('create_refund', String(refund._id), 'sent');
  return refundView(refund);
}

/**
 * Undoes a reservation when the gateway rejected the refund: reverses the posting, frees capacity.
 * @param {string} merchantId @param {string} refundId
 */
export async function cancelReservation(merchantId, refundId) {
  const session = await mongoose.startSession();
  try {
    await withCountedTransaction(session, 'refund_cancel', async () => {
      await releaseReservation(merchantId, refundId, session);
    });
  } finally {
    await session.endSession();
  }
  await commands.recordOutcome('create_refund', refundId, 'rejected');
}

/**
 * The reservation undo itself, without looking at the reviews it may change: reverses the posting and frees the capacity. The caller that
 * books the money again at once uses this and checks the answers itself.
 * @param {string} merchantId @param {string} refundId @param {import('mongoose').ClientSession} session
 * @param {Record<string, unknown>} [extra] what to record on the ended request
 * @returns {Promise<{ paymentId: string, freed: boolean } | null>} null when the refund was already settled
 */
export async function giveBackReservation(merchantId, refundId, session, extra = {}) {
  const failed = await refundRepo.settle(refundId, 'failed', session, extra);
  if (!failed) return null; // already settled by a webhook; nothing to undo
  if (!failed.orphan)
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
  return { paymentId: String(failed.paymentId), freed: !failed.orphan };
}

/**
 * The reservation undo, inside the caller's transaction (also used when a human releases a held refund). Capacity came back, so a
 * "recorded elsewhere" answer that fits now is stale and is opened again.
 * @param {string} merchantId @param {string} refundId @param {import('mongoose').ClientSession} session
 * @param {Record<string, unknown>} [extra] what to record on the ended request
 */
export async function releaseReservation(merchantId, refundId, session, extra = {}) {
  const gave = await giveBackReservation(merchantId, refundId, session, extra);
  if (gave?.freed) await exceptions.reopenFitting(merchantId, gave.paymentId, session);
  return gave !== null;
}
