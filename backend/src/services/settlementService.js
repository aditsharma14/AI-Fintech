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
import { formatAmount } from '../lib/money.js';
import * as ledgerService from './ledgerService.js';
import { releaseReservation } from './refundService.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {{ _id: unknown, merchantId: unknown, orderId: unknown, gateway?: string, status?: string, currency?: string, amount: number, refundedAmount?: number | null, refundPending?: number | null, captureHold?: unknown, captureOutcome?: string | null }} PaymentDoc */
/** @typedef {{ amount?: unknown, currency?: unknown }} Observed what the gateway says it charged */

/** The currency of a payment; one that never recorded it is in rupees. @param {{ currency?: string }} p */
const currencyOf = (p) => p.currency ?? 'INR';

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

/** What the exception says when the gateway reports a refund again under another id or with other figures. */
// Stryker disable StringLiteral: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant; pinned word for word by webhookHolds.test.js and r9ExternalRefund.test.js
export const REPEATED_NOTE =
  'the gateway reports this refund again with another id or other figures: it may have refunded twice';
// Stryker restore StringLiteral

/**
 * A second gateway refund id under one of our refunds gets a review of its own (a refund booked once per gateway id), whatever the first one did.
 * @param {PaymentDoc} p @param {string} refundId @param {{ gatewayRef: string, expected: number, actual?: number, actualCurrency?: string }} what @param {Session} session
 */
async function openRepeated(
  p,
  refundId,
  { gatewayRef, expected, actual, actualCurrency },
  session,
) {
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: String(p.gateway),
      reason: 'refund_repeated',
      reference: `${refundId}:${gatewayRef}`,
      paymentId: p._id,
      gatewayRef,
      expected,
      expectedCurrency: currencyOf(p),
      actual,
      actualCurrency,
      note: REPEATED_NOTE,
    },
    session,
  );
}

/**
 * Opens a reconciliation exception for a refund whose gateway amount or currency differs from ours; the refund stays unsettled.
 * @param {PaymentDoc} p @param {{ refundId: string, expected: number, difference: string, seen: Observed, gatewayRefundId: string }} what @param {Session} session
 */
async function holdRefund(p, { refundId, expected, difference, seen, gatewayRefundId }, session) {
  const actual = typeof seen.amount === 'number' ? seen.amount : undefined;
  const actualCurrency = typeof seen.currency === 'string' ? seen.currency : undefined;
  const waiting = await exceptions.openFor(p.merchantId, 'refund_mismatch', refundId, session);
  if (waiting?.gatewayRef && waiting.gatewayRef !== gatewayRefundId)
    return openRepeated(
      p,
      refundId,
      { gatewayRef: gatewayRefundId, expected, actual, actualCurrency },
      session,
    );
  const made = actual === undefined ? 'no amount' : formatAmount(actual, actualCurrency);
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: p.gateway ?? 'unknown',
      reason: 'refund_mismatch',
      reference: refundId,
      expected,
      expectedCurrency: currencyOf(p),
      actual,
      actualCurrency,
      gatewayRef: gatewayRefundId,
      note: `the gateway refunded ${made} and we asked for ${formatAmount(expected, currencyOf(p))}`,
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
 * What a person may book from the gateway's own report of a refund: a whole number of paise in the payment's currency, under an id not yet booked.
 * @param {PaymentDoc} p @param {{ amount?: unknown, currency?: unknown, gatewayRefundId: string }} gw @param {string | null} ownRefundId @param {Session} session
 * @returns {Promise<number>} the amount to book
 */
async function assertBookable(p, gw, ownRefundId, session) {
  if (gw.currency !== currencyOf(p))
    throw conflict(
      `The gateway refunded in ${String(gw.currency ?? 'an unknown currency')}, the payment is in ${currencyOf(p)}: it cannot be booked here`,
      'REFUND_CURRENCY_MISMATCH',
    );
  if (typeof gw.amount !== 'number' || !Number.isSafeInteger(gw.amount) || gw.amount < 1)
    throw conflict('The gateway named no usable amount for this refund', 'REFUND_AMOUNT_UNKNOWN');
  const known = await refundRepo.findByGatewayId(
    String(p.merchantId),
    gw.gatewayRefundId,
    session,
    p.gateway,
  );
  if (known && String(known._id) !== ownRefundId)
    throw conflict(
      `The gateway refund ${gw.gatewayRefundId} is already booked`,
      'REFUND_ALREADY_BOOKED',
    );
  return gw.amount;
}

/**
 * Takes the amount out of what the payment can still refund (409 when it cannot), then posts the reservation Dr merchant_balance / Cr refunds_payable.
 * Returns the payment as it is now, which the settlement must start from. An orphan refund was never counted on the payment, so it reserves nothing.
 * @param {PaymentDoc} p @param {{ _id: unknown, orphan?: boolean | null }} refund @param {{ amount: number, keyPrefix: string }} what keyPrefix: a refund put back must not reuse the journal key of its first reservation @param {Session} session
 */
async function reserveFor(p, refund, { amount, keyPrefix }, session) {
  const merchantId = String(p.merchantId);
  let now = p;
  if (!refund.orphan) {
    const reserved = await paymentRepo.reserveRefundCapacity(
      merchantId,
      String(p._id),
      amount,
      session,
    );
    if (!reserved)
      throw conflict(
        'The payment can no longer take this refund (it was refunded again, or is disputed): nothing was booked',
        'REFUND_NO_CAPACITY',
      );
    now = reserved;
  }
  await ledgerService.post(
    merchantId,
    [
      {
        account: refund.orphan ? 'gateway_receivable' : 'merchant_balance',
        side: 'debit',
        amount,
      },
      { account: 'refunds_payable', side: 'credit', amount },
    ],
    { reference: String(p._id), idempotencyKey: `${keyPrefix}:${String(refund._id)}`, session },
  );
  return now;
}

/**
 * The gateway really made a refund we had released or seen rejected, and a person confirmed it: book what the gateway really moved (its amount, in
 * the payment's currency), put that reservation back (the payment must still be able to take it), then settle it through the one refund path.
 * Whatever our own request asked beyond that stays free. All in the caller's transaction.
 * @param {PaymentDoc} p @param {{ _id: unknown, amount: number, orphan?: boolean | null }} refund
 * @param {{ gatewayRefundId: string, amount?: unknown, currency?: unknown }} gw @param {Session} session
 */
export async function rebookReleasedRefund(p, refund, gw, session) {
  const refundId = String(refund._id);
  const amount = await assertBookable(p, gw, refundId, session);
  const now = await reserveFor(p, refund, { amount, keyPrefix: 'refund-rereserve' }, session);
  await refundRepo.reopen(refundId, amount, session);
  return applyRefundProcessed(
    now,
    { refundId, amount, gatewayRefundId: gw.gatewayRefundId },
    session,
    { amount, currency: currencyOf(now) },
  );
}

/**
 * A refund the gateway made that we never asked for (or a second one for a refund we booked), confirmed by a person: record it with the gateway's id
 * and amount through the one refund path, within what the payment can still take. It is never sent to the gateway: it already happened.
 * @param {PaymentDoc} p @param {{ gatewayRefundId: string, amount?: unknown, currency?: unknown }} gw @param {Session} session
 */
export async function bookExternalRefund(p, gw, session) {
  const own = await refundRepo.findByGatewayId(
    String(p.merchantId),
    gw.gatewayRefundId,
    session,
    p.gateway,
  );
  // The gateway's own id already belongs to a refund of ours that nobody has settled: that refund is the one the gateway made, so it is settled, not booked a second time.
  if (own && ['pending', 'unknown'].includes(own.status))
    return applyRefundProcessed(
      p,
      { refundId: String(own._id), amount: own.amount, gatewayRefundId: gw.gatewayRefundId },
      session,
      { amount: gw.amount, currency: gw.currency },
    );
  const amount = await assertBookable(p, gw, null, session);
  const refund = await refundRepo.create(
    {
      merchantId: p.merchantId,
      paymentId: p._id,
      amount,
      reason: 'made at the gateway outside this system; recorded by a person',
    },
    session,
  );
  const now = await reserveFor(p, refund, { amount, keyPrefix: 'refund-reserve' }, session);
  return applyRefundProcessed(
    now,
    { refundId: String(refund._id), amount, gatewayRefundId: gw.gatewayRefundId },
    session,
    { amount, currency: currencyOf(now) },
  );
}

/**
 * The refund settled, so its hold ends. If the hold was about another gateway refund id, that refund is still unbooked money: it gets its own review.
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
 * A refund of ours settled with the gateway's own id by the normal path (webhook or resolver): each review still open about that very id is answered.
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
 * A refund a human already settled or released is finished (a late, odd event for it opens nothing). And one booking per gateway refund id, whoever asks:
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
 * Our own request produced a gateway refund that is already booked as another refund: the money is counted once, so this request ends as failed,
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
