// Cardholder disputes: opened holds the money, won releases it, lost gives it away. Runs inside the webhook transaction (D71).
import { Dispute } from '../models/dispute.js';
import { Payment } from '../models/payment.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';
import * as ledgerService from './ledgerService.js';

/** @typedef {import('mongoose').ClientSession} Session */
/**
 * @typedef
 * {{ _id: unknown, merchantId: unknown, gateway: string, status: string, currency?: string, amount: number,
 *     refundedAmount?: number | null, refundPending?: number | null, disputedAmount?: number | null }}
 * PaymentDoc
 */
/** @typedef {{ status: 'processed' | 'deferred' | 'ignored', note?: string, merchantId?: unknown }} Outcome */

const HOLDABLE = ['captured', 'partially_refunded', 'refunded'];

/** @param {unknown} v @returns {v is number} */
const isPaise = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * @param {PaymentDoc} payment
 * @param {Session} session
 * @param {{ lines: Array<{ account: string, side: 'debit' | 'credit', amount: number }>, key: string }} p
 */
const book = (payment, session, { lines, key }) =>
  ledgerService.post(String(payment.merchantId), lines, {
    reference: String(payment._id),
    idempotencyKey: key,
    session,
  });

/**
 * @param {{ currency?: unknown }} data
 * @param {PaymentDoc} payment Same rule as a capture: a missing or different currency is a mismatch, never a pass.
 */
const wrongCurrency = (data, payment) => data.currency !== (payment.currency ?? 'INR');

/**
 * Why this dispute.opened cannot be booked now, or null.
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @returns {{ status: 'deferred' | 'ignored', note: string } | null}
 */
function openProblem(data, payment) {
  if (typeof data.disputeId !== 'string' || !isPaise(data.amount))
    return { status: 'ignored', note: 'anomaly:dispute_malformed' };
  if (wrongCurrency(data, payment))
    return { status: 'ignored', note: 'anomaly:dispute_currency_mismatch' };
  if (payment.status === 'pending' || payment.status === 'created')
    return { status: 'deferred', note: 'dispute_before_capture' };
  if (!HOLDABLE.includes(payment.status))
    return { status: 'ignored', note: `anomaly:dispute_on_${payment.status}` };
  if (data.amount > payment.amount)
    return { status: 'ignored', note: 'anomaly:dispute_amount_exceeds_payment' };
  return null;
}

/**
 * dispute.opened: Dr merchant_balance / Cr disputes_held.
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
async function open(data, payment, session) {
  const merchantId = payment.merchantId;
  const problem = openProblem(data, payment);
  if (problem) return { ...problem, merchantId };
  const amount = /** @type {number} */ (data.amount);
  const gatewayDisputeId = /** @type {string} */ (data.disputeId);
  const gateway = payment.gateway;
  if (await Dispute.exists({ gateway, gatewayDisputeId }).session(session))
    return { status: 'ignored', note: 'already_applied', merchantId };

  const committed =
    (payment.refundedAmount ?? 0) + (payment.refundPending ?? 0) + (payment.disputedAmount ?? 0);
  /** @type {Record<string, unknown>} */
  const doc = {
    merchantId,
    paymentId: payment._id,
    gateway,
    gatewayDisputeId,
    amount,
    overcommitted: committed + amount > payment.amount,
  };
  // Stryker disable next-line BooleanLiteral: `ordered` only matters for a multi-document insert; this inserts exactly one
  const [dispute] = await Dispute.create([doc], { session, ordered: true });
  await Payment.updateOne({ _id: payment._id }, { $inc: { disputedAmount: amount } }, { session });
  await ledgerService.ensureChart(String(merchantId), session);
  await book(payment, session, {
    key: `dispute-open:${dispute._id}`,
    lines: [
      { account: 'merchant_balance', side: 'debit', amount },
      { account: 'disputes_held', side: 'credit', amount },
    ],
  });
  return { status: 'processed', merchantId };
}

/**
 * The dispute a close names, if we know it.
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @param {Session} session
 */
const disputeNamed = (data, payment, session) =>
  typeof data.disputeId === 'string'
    ? Dispute.findOne({ gateway: payment.gateway, gatewayDisputeId: data.disputeId }).session(
        session,
      )
    : null;

/**
 * What is wrong with a close that names this dispute, or null.
 * @param {{ amount: number }} existing
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 */
function closeAnomaly(existing, data, payment) {
  if (existing.amount !== data.amount) return 'anomaly:dispute_amount_mismatch';
  return wrongCurrency(data, payment) ? 'anomaly:dispute_currency_mismatch' : null;
}

/**
 * dispute.won (hold released) or dispute.lost (hold given to the cardholder via the gateway).
 * @param {'won' | 'lost'} to
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
async function close(to, data, payment, session) {
  const merchantId = payment.merchantId;
  const existing = await disputeNamed(data, payment, session);
  if (!existing || String(existing.paymentId) !== String(payment._id))
    return { status: 'deferred', note: 'dispute_before_open', merchantId };
  const anomaly = closeAnomaly(existing, data, payment);
  if (anomaly) return { status: 'ignored', note: anomaly, merchantId };
  // Legal transitions: only opened -> won | lost. The conditional update is what makes two racing closes safe.
  const closed = await Dispute.findOneAndUpdate(
    { _id: existing._id, status: 'opened' },
    { $set: { status: to, closedAt: new Date() } },
    { session },
  );
  if (!closed)
    return {
      status: 'ignored',
      note: existing.status === to ? 'already_applied' : 'anomaly:dispute_closed',
      merchantId,
    };
  const { amount } = existing;
  const release = to === 'won';
  if (release) {
    await Payment.updateOne(
      { _id: payment._id },
      { $inc: { disputedAmount: -amount } },
      { session },
    );
    // Capacity came back: a "recorded elsewhere" answer that fits now is stale.
    await exceptions.reopenFitting(merchantId, payment._id, session);
  }
  await book(payment, session, {
    key: `dispute-${to}:${existing._id}`,
    lines: [
      { account: 'disputes_held', side: 'debit', amount },
      { account: release ? 'merchant_balance' : 'gateway_receivable', side: 'credit', amount },
    ],
  });
  return { status: 'processed', merchantId };
}

/**
 * Every anomaly:dispute_* result is something a human must look at: it opens one exception for the payment (and refunds on it stop until
 * it is resolved, see requestRefund). Nothing is booked, so the ledger is unchanged, but the anomaly is never only a webhook note.
 * @param {Outcome} result @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>}
 */
async function flagAnomaly(result, payment, session) {
  if (!result.note?.startsWith('anomaly:dispute_')) return result;
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason: 'dispute_anomaly',
      reference: String(payment._id),
      paymentId: payment._id,
      expected: payment.amount,
      note: result.note,
    },
    session,
  );
  return result;
}

/**
 * dispute.opened.
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
export const onOpened = async (data, payment, session) =>
  flagAnomaly(await open(data, payment, session), payment, session);

/**
 * dispute.won or dispute.lost.
 * @param {'won' | 'lost'} to
 * @param {{ disputeId?: unknown, amount?: unknown, currency?: unknown }} data
 * @param {PaymentDoc} payment
 * @param {Session} session
 * @returns {Promise<Outcome>}
 */
export const onClosed = async (to, data, payment, session) =>
  flagAnomaly(await close(to, data, payment, session), payment, session);
