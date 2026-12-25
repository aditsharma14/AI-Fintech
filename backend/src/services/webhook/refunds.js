// Refund events: settle our own refund, or open a review for money the gateway moved that our books cannot explain.
import { fitsRefund, formatAmount } from '../../lib/money.js';
import { reportsOf, sameFigures } from '../../lib/reviewReports.js';
import * as refundRepo from '../../repositories/refundRepo.js';
import * as settlement from '../settlementService.js';
import * as exceptions from '../../repositories/reconExceptionRepo.js';
import { ALREADY } from './shared.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */
/** @typedef {import('./shared.js').HookData} HookData */
/** @typedef {import('./shared.js').Outcome} Outcome */

/**
 * A refund event for a refund that is no longer waiting: one we released or saw rejected (the gateway made it after all), or one already
 * processed that the gateway reports again with another id or other figures. Null when it is just a repeat.
 * @param {{ status: string, amount: number, gatewayRefundId?: string | null }} refund @param {PaymentDoc} payment @param {HookData} data
 * @returns {'refund_after_release' | 'refund_repeated' | null}
 */
export function settledRefundProblem(refund, payment, data) {
  if (refund.status === 'failed') return 'refund_after_release';
  if (refund.status !== 'processed') return null;
  const stored = refund.gatewayRefundId;
  const otherId =
    Boolean(stored) && !String(stored).startsWith('manual:') && stored !== String(data.refundId);
  const otherFigures =
    data.amount !== refund.amount || data.currency !== (payment.currency ?? 'INR');
  return otherId || otherFigures ? 'refund_repeated' : null;
}

/**
 * The figures of a refund confirmed after release, for the person reading: both amounts, both currencies, and whether it can be booked.
 * @param {PaymentDoc} payment @param {{ amount: number }} refund @param {HookData} data
 */
export function releasedRefundText(payment, refund, data) {
  const ours = payment.currency ?? 'INR';
  const made =
    typeof data.amount === 'number'
      ? formatAmount(data.amount, data.currency)
      : 'an unknown amount';
  const base = `the gateway confirmed a refund we had released or seen rejected: we asked for ${formatAmount(refund.amount, ours)}, the gateway made ${made}`;
  if (data.currency !== ours || typeof data.amount !== 'number')
    return `${base}; the figures differ from the payment's, so it cannot be booked as a refund`;
  const left =
    payment.amount -
    (payment.refundedAmount ?? 0) -
    (payment.refundPending ?? 0) -
    (payment.disputedAmount ?? 0);
  return left < data.amount
    ? `${base}; the payment was refunded again and only ${formatAmount(left, ours)} is refundable, so it cannot be booked as a refund`
    : `${base}; it can be booked`;
}

/**
 * What a person reads on the exception.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} reason
 * @param {PaymentDoc} payment
 * @param {{ amount: number } | null} refund
 * @param {HookData} data
 */
function refundProblemText(reason, payment, refund, data) {
  if (reason === 'refund_unknown')
    return 'the gateway reports a refund that none of our refunds match';
  if (reason === 'refund_repeated') return settlement.REPEATED_NOTE;
  return releasedRefundText(payment, /** @type {{ amount: number }} */ (refund), data);
}

/**
 * Which review this refund event belongs to, and under what key. Each gateway refund id has its own review (one booked once), so two ids
 * for one of our refunds do not hide each other; a second id while the first is still waiting is a repeat.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} wanted
 * @param {{ payment: PaymentDoc, refund: { _id: unknown } | null, data: HookData }} what @param {Session} session
 * @returns {Promise<{ reason: 'refund_after_release' | 'refund_unknown' | 'refund_repeated', reference: string }>}
 */
async function refundReview(wanted, { payment, refund, data }, session) {
  const base = String(refund?._id ?? data.reference ?? data.refundId);
  const gw = data.refundId === undefined ? undefined : String(data.refundId);
  if (wanted === 'refund_after_release') {
    const waiting = await exceptions.openFor(payment.merchantId, wanted, base, session);
    if (waiting && waiting.gatewayRef !== gw)
      return { reason: 'refund_repeated', reference: `${base}:${gw}` };
    return { reason: wanted, reference: base };
  }
  // An id the gateway reports for money none of our refunds explains is keyed by payment too: the same id on two payments is two reviews,
  // each blocking its own payment.
  const own = refund ? '' : `:${String(payment._id)}`;
  return { reason: wanted, reference: gw ? `${base}:${gw}${own}` : `${base}${own}` };
}

/**
 * What a person already answered about this very gateway refund, against what the gateway now reports. Quiet only when the answer was
 * "recorded elsewhere" and the figures are identical; anything else contradicts it and must be reviewed again, saying whose answer it was.
 * @param {PaymentDoc} payment @param {HookData} data @param {Session} session
 * @returns {Promise<{ quiet: boolean, reminder: string }>}
 */
export async function earlierAnswer(payment, data, session) {
  const none = { quiet: false, reminder: '' };
  // Stryker disable next-line ConditionalExpression: equivalent: without an id the lookup is for the text "undefined", which no review has
  if (data.refundId === undefined) return none;
  const last = await exceptions.lastOutsideAnswer(
    payment.merchantId,
    payment._id,
    String(data.refundId),
    session,
  );
  if (!last) return none;
  const answeredThese = reportsOf(last).some((r) =>
    sameFigures(r, { amount: data.amount, currency: data.currency }),
  );
  // The answer holds only while the refund still cannot be booked: if the payment can take it now, the person must see it again.
  const stillTrue = !fitsRefund(payment, data.amount, data.currency);
  if (last.outcome === 'recorded_elsewhere' && answeredThese && stillTrue)
    return { quiet: true, reminder: '' };
  const day = last.resolvedAt ? last.resolvedAt.toISOString().slice(0, 10) : 'an earlier day';
  const now =
    typeof data.amount === 'number'
      ? formatAmount(data.amount, data.currency)
      : 'an unknown amount';
  return {
    quiet: false,
    reminder: `The last review of this refund was closed on ${day} by ${last.resolvedBy ?? 'someone'} as ${last.outcome}, and the gateway now reports ${now}; `,
  };
}

/**
 * The gateway moved money for a refund we cannot book on our own: open one exception, with the payment named, so refunds on it stop.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} wanted
 * @param {{ payment: PaymentDoc, refund: { _id: unknown, amount: number } | null, data: HookData }} what
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
async function flagRefund(wanted, { payment, refund, data }, session) {
  const earlier = await earlierAnswer(payment, data, session);
  if (earlier.quiet) return { status: 'ignored', note: ALREADY, merchantId: payment.merchantId };
  const { reason, reference } = await refundReview(wanted, { payment, refund, data }, session);
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason,
      reference,
      paymentId: payment._id,
      gatewayRef: data.refundId === undefined ? undefined : String(data.refundId),
      expected: refund?.amount,
      expectedCurrency: refund ? (payment.currency ?? 'INR') : undefined,
      actual: typeof data.amount === 'number' ? data.amount : undefined,
      actualCurrency: data.currency,
      note: earlier.reminder + refundProblemText(reason, payment, refund, data),
    },
    session,
  );
  return { status: 'ignored', note: `anomaly:${reason}`, merchantId: payment.merchantId };
}

/**
 * Is this the very refund (same gateway id, amount and currency) we already booked, by the normal path or by a person? Then it is a repeat.
 * @param {PaymentDoc} payment @param {HookData} data @param {Session} session
 */
async function isBooked(payment, data, session) {
  if (data.refundId === undefined) return false;
  const booked = await refundRepo.findByGatewayId(
    String(payment.merchantId),
    String(data.refundId),
    session,
  );
  return (
    booked !== null &&
    String(booked.paymentId) === String(payment._id) &&
    booked.status === 'processed' &&
    booked.amount === data.amount &&
    data.currency === (payment.currency ?? 'INR')
  );
}

/**
 * A repeat of a refund already booked is not news, unless it is the answer to a request of ours still waiting: that request must end
 * (once).
 * @param {{ paymentId: unknown, status: string } | null} refund @param {PaymentDoc} payment @param {HookData} data @param {Session} session
 */
async function isRepeat(refund, payment, data, session) {
  const waiting =
    refund !== null &&
    String(refund.paymentId) === String(payment._id) &&
    ['pending', 'unknown'].includes(refund.status);
  return !waiting && (await isBooked(payment, data, session));
}

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
export async function onRefundProcessed(data, payment, session) {
  const merchantId = payment.merchantId;
  // Refund before capture: keep it and retry once the capture lands (never lost).
  if (payment.status === 'pending' || payment.status === 'created')
    return { status: 'deferred', note: 'refund_before_capture', merchantId };
  const refund = await refundRepo.findById(String(data.reference), session);
  if (await isRepeat(refund, payment, data, session))
    return { status: 'ignored', note: ALREADY, merchantId };
  if (!refund || String(refund.paymentId) !== String(payment._id))
    return flagRefund('refund_unknown', { payment, refund: null, data }, session);
  const problem = settledRefundProblem(refund, payment, data);
  if (problem) return flagRefund(problem, { payment, refund, data }, session);
  return settleRefund(refund, payment, data, session);
}

/**
 * Our own waiting request, answered by the gateway: settle it at the gateway's figures, and answer any review about that very id.
 * @param {{ _id: unknown, amount: number }} refund
 * @param {PaymentDoc} payment
 * @param {HookData} data
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
async function settleRefund(refund, payment, data, session) {
  const merchantId = payment.merchantId;
  const seen = { amount: data.amount, currency: data.currency };
  const result = await settlement.applyRefundProcessed(
    payment,
    {
      refundId: String(refund._id),
      amount: refund.amount,
      gatewayRefundId: String(data.refundId),
    },
    session,
    seen,
  );
  if (result === 'held') return { status: 'ignored', note: 'anomaly:refund_mismatch', merchantId };
  if (result === 'applied')
    await settlement.answerReviewsFor(payment, String(data.refundId), session);
  return {
    status: result === 'applied' ? 'processed' : 'ignored',
    note: result === 'applied' ? undefined : ALREADY,
    merchantId,
  };
}
