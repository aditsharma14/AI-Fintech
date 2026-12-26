// Payment events: a capture (on time or late) and a failure.
import * as orderRepo from '../../repositories/orderRepo.js';
import { reserveOrphanRefundIn } from '../refundService.js';
import * as settlement from '../settlementService.js';
import * as exceptions from '../../repositories/reconExceptionRepo.js';
import { formatAmount } from '../../lib/money.js';
import { ALREADY } from './shared.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */
/** @typedef {import('./shared.js').HookData} HookData */
/** @typedef {import('./shared.js').Outcome} Outcome */

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome | null>} */
async function holdIfMismatched(data, payment, session) {
  const difference = settlement.captureMismatch(payment, data);
  if (!difference) return null;
  await settlement.holdForReview(payment, difference, data, session);
  const kind = difference.startsWith('amount') ? 'amount_mismatch' : 'currency_mismatch';
  return { status: 'ignored', note: `anomaly:${kind}`, merchantId: payment.merchantId };
}

/**
 * A human recorded that the customer was already refunded at the gateway. An automatic refund now could pay twice, so nothing is booked or
 * sent: a person decides.
 * @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>}
 */
async function holdLateCaptureForPerson(payment, session) {
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason: 'capture_after_manual_refund',
      reference: String(payment._id),
      expected: payment.amount,
      actual: payment.amount,
      note: 'the gateway reports a correct capture, but a person already recorded that the customer was refunded at the gateway',
    },
    session,
  );
  return {
    status: 'processed',
    note: 'anomaly:capture_after_manual_refund',
    merchantId: payment.merchantId,
  };
}

/**
 * The gateway already refunded part of this payment outside our books, and now reports the capture: the automatic full refund could pay
 * the same money twice, so nothing is booked or sent and one review shows both figures.
 * @param {PaymentDoc} payment @param {Array<{ amount: number, currency: string | null }>} outside @param {Session} session
 * @returns {Promise<Outcome>}
 */
async function holdLateCaptureAfterOutsideRefund(payment, outside, session) {
  const made = outside.map((r) => formatAmount(r.amount, r.currency ?? undefined)).join(' and ');
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason: 'capture_after_manual_refund',
      reference: String(payment._id),
      paymentId: payment._id,
      expected: payment.amount,
      actual: payment.amount,
      note: `the gateway reports a correct capture of ${formatAmount(payment.amount, payment.currency)}, but it had already refunded ${made} on this payment outside our books; an automatic full refund could pay the same money twice, so nothing was booked or refunded`,
    },
    session,
  );
  return {
    status: 'processed',
    note: 'anomaly:capture_after_manual_refund',
    merchantId: payment.merchantId,
  };
}

/** @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
async function onLateCapture(payment, session) {
  const merchantId = payment.merchantId;
  if (payment.captureOutcome === 'customer_refunded_at_gateway')
    return holdLateCaptureForPerson(payment, session);
  const outside = await exceptions.outsideRefunds(merchantId, payment._id, session);
  if (outside.length > 0) return holdLateCaptureAfterOutsideRefund(payment, outside, session);
  // Late capture (ADR D69): the customer was charged for an attempt we gave up on. Whether or not another payment
  // paid the order, the defined end is book-and-refund, atomically; the payment keeps its terminal status.
  const order = await orderRepo.findById(String(merchantId), String(payment.orderId), session);
  // Stryker disable next-line OptionalChaining: defensive; a payment always has an order, and a missing one would throw here either way
  const duplicate = order?.status === 'paid';
  await reserveOrphanRefundIn(
    session,
    payment,
    duplicate
      ? 'auto: duplicate capture on paid order'
      : `auto: capture after ${payment.status === 'failed' ? 'failure' : 'expiry'}`,
  );
  return {
    status: 'processed',
    note: duplicate ? 'anomaly:duplicate_capture_auto_refund' : 'anomaly:late_capture_auto_refund',
    merchantId,
  };
}

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
export async function onCaptured(data, payment, session) {
  const merchantId = payment.merchantId;
  // The same check the poller uses, whatever the payment's status: a mismatch is held and shown to a human, never booked.
  const held = await holdIfMismatched(data, payment, session);
  if (held) return held;
  if (payment.status === 'pending') {
    await settlement.capture(payment, session, data);
    return { status: 'processed', merchantId };
  }
  // "Failed" and then "captured": the customer was charged for an attempt we closed. Same end as after expiry (D69): book it, refund it.
  if (payment.status === 'expired' || payment.status === 'failed')
    return onLateCapture(payment, session);
  return { status: 'ignored', note: ALREADY, merchantId };
}

/** @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
export async function onFailed(payment, session) {
  const merchantId = payment.merchantId;
  if (payment.status !== 'pending') return { status: 'ignored', note: ALREADY, merchantId };
  await settlement.close(payment, 'failed', 'gateway_failed', session);
  return { status: 'processed', merchantId };
}
