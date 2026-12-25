// Settling a refund: the one path every confirmation takes, and the end of the holds and reviews it answers.
import * as exceptions from '../../repositories/reconExceptionRepo.js';
import * as refundRepo from '../../repositories/refundRepo.js';
import * as ledgerService from '../ledgerService.js';
import { releaseReservation } from '../refundService.js';
import { transition } from '../paymentStateMachine.js';
import { captureMismatch } from './capture.js';
import { openRepeated, holdRefund } from './refundHolds.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */
/** @typedef {import('./shared.js').Observed} Observed */

/**
 * The refund settled, so its hold ends. If the hold was about another gateway refund id, that refund is still unbooked money: it gets its
 * own review.
 * @param {PaymentDoc} p @param {{ refundId: string, gatewayRefundId: string }} what @param {Session} session
 */
async function endHold(p, { refundId, gatewayRefundId }, session) {
  const hold = await exceptions.openFor(p.merchantId, 'refund_mismatch', refundId, session);
  if (hold?.gatewayRef && hold.gatewayRef !== gatewayRefundId)
    await openRepeated(
      p,
      refundId,
      {
        gatewayRef: hold.gatewayRef,
        expected: hold.expected ?? 0,
        actual: hold.actual ?? undefined,
        actualCurrency: hold.actualCurrency ?? undefined,
      },
      session,
    );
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
}

/**
 * A refund of ours settled with the gateway's own id by the normal path (webhook or resolver): each review still open about that very id is
 * answered.
 * A person booking a review does not call this, so a second review for the same id stays open and is refused with its reason.
 * @param {PaymentDoc} p @param {string} gatewayRefundId @param {Session} session
 */
export const answerReviewsFor = (p, gatewayRefundId, session) =>
  exceptions.closeByGatewayRef(
    {
      merchantId: p.merchantId,
      gatewayRef: gatewayRefundId,
      outcome: 'matching_event',
      note: 'auto: this gateway refund was booked as the refund it belongs to',
    },
    session,
  );

/**
 * A refund a human already settled or released is finished (a late, odd event for it opens nothing). And one booking per gateway refund id,
 * whoever asks:
 * if the id is already booked as another refund, our own request ends here without a second booking.
 * @param {PaymentDoc} p @param {{ refundId: string, gatewayRefundId: string }} what @param {Session} session
 * @returns {Promise<'already_settled' | null>}
 */
async function alreadyFinished(p, { refundId, gatewayRefundId }, session) {
  const current = await refundRepo.findById(refundId, session);
  if (current && !['pending', 'unknown'].includes(current.status)) return 'already_settled';
  const owner = await refundRepo.findByGatewayId(
    String(p.merchantId),
    gatewayRefundId,
    session,
    p.gateway,
  );
  if (owner && String(owner._id) !== refundId && owner.status === 'processed')
    return endAsDuplicate(p, { refundId, ownerId: String(owner._id) }, session);
  return null;
}

/**
 * Our own request produced a gateway refund that is already booked as another refund: the money is counted once, so this request ends as
 * failed,
 * gives its reservation back (no settle entry is posted) and says which refund carries the id.
 * @param {PaymentDoc} p @param {{ refundId: string, ownerId: string }} what @param {Session} session
 * @returns {Promise<'already_settled'>}
 */
async function endAsDuplicate(p, { refundId, ownerId }, session) {
  await releaseReservation(String(p.merchantId), refundId, session, { duplicateOf: ownerId });
  await refundRepo.clearHold(refundId, session);
  await exceptions.closeOpen(
    {
      merchantId: p.merchantId,
      reason: 'refund_mismatch',
      reference: refundId,
      outcome: 'gateway_id_booked_elsewhere',
      note: `auto: the gateway refund of this request is already booked as refund ${ownerId}`,
    },
    session,
  );
  return 'already_settled';
}

/** The two lines every settled refund posts: what we owed the merchant is paid out of what the gateway owed us. @param {number} amount */
const settleLines = (amount) => [
  { account: 'refunds_payable', side: 'debit', amount },
  { account: 'gateway_receivable', side: 'credit', amount },
];

/**
 * The money moves once the refund is settled: only the books for an orphan refund (the payment never counted it), the payment and the books
 * otherwise.
 * @param {PaymentDoc} p @param {{ refundId: string, amount: number, orphan: boolean }} what @param {Session} session
 */
async function bookSettled(p, { refundId, amount, orphan }, session) {
  const reference = String(p._id);
  const idempotencyKey = `refund-settle:${refundId}`;
  if (orphan) {
    // The payment never counted this money, so only the books move: refunds_payable -> gateway_receivable.
    await ledgerService.post(String(p.merchantId), settleLines(amount), {
      reference,
      idempotencyKey,
      session,
    });
    return;
  }
  const refunded = (p.refundedAmount ?? 0) + amount;
  await transition(
    String(p.merchantId),
    reference,
    refunded === p.amount ? 'refunded' : 'partially_refunded',
    {
      reason: `refund_processed:${refundId}`,
      session,
      patch: {
        refundedAmount: refunded,
        refundPending: Math.max(0, (p.refundPending ?? 0) - amount),
      },
      ledger: { reference, idempotencyKey, lines: settleLines(amount) },
    },
  );
}

/**
 * Applies a gateway-confirmed refund: settles the refund, moves the payment, posts Dr refunds_payable / Cr gateway_receivable.
 * The gateway's own amount and currency (`seen`) must equal ours (ADR D85); a missing value is a mismatch. Otherwise it is held for a
 * human.
 * @param {PaymentDoc} p
 * @param {{ refundId: string, amount: number, gatewayRefundId: string }} refund
 * @param {Session} session
 * @param {Observed} seen
 * @returns {Promise<'applied' | 'already_settled' | 'held'>}
 */
export async function applyRefundProcessed(
  p,
  { refundId, amount, gatewayRefundId },
  session,
  seen,
) {
  const finished = await alreadyFinished(p, { refundId, gatewayRefundId }, session);
  if (finished) return finished;
  const difference = captureMismatch({ ...p, amount }, seen);
  if (difference) {
    await holdRefund(p, { refundId, expected: amount, difference, seen, gatewayRefundId }, session);
    return 'held';
  }
  const settled = await refundRepo.settle(refundId, 'processed', session, {
    gatewayRefundId,
    gateway: p.gateway,
  });
  if (!settled) return 'already_settled';

  // A refund that was held and now settles is no longer held: its flag and its exception end in the same transaction.
  await refundRepo.clearHold(refundId, session);
  await endHold(p, { refundId, gatewayRefundId }, session);
  await bookSettled(p, { refundId, amount, orphan: Boolean(settled.orphan) }, session);
  return 'applied';
}
