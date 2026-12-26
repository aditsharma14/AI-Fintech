// Persistence for reconciliation exceptions raised by money paths (holds); one open exception per item, however often the item recurs.
import mongoose from 'mongoose';
import { ReconException } from '../models/reconException.js';
import { Payment } from '../models/payment.js';
import { fitsRefund, formatAmount } from '../lib/money.js';
import { reportsOf, sameFigures } from '../lib/reviewReports.js';

/**
 * @typedef
 * {'capture_mismatch' | 'refund_mismatch' | 'dispute_anomaly' | 'webhook_dead' | 'capture_after_manual_refund' | 'refund_after_release' |
 *   'refund_unknown' | 'refund_repeated'}
 * HoldReason
 */

/** Reasons that stop refunds on the payment they are about while open (dispute_anomaly names the payment as its reference). */
/** @type {Array<'refund_mismatch' | 'refund_after_release' | 'refund_unknown' | 'refund_repeated'>} */
const BLOCKING = ['refund_mismatch', 'refund_after_release', 'refund_unknown', 'refund_repeated'];

/** The reasons about money the gateway made, whose "recorded elsewhere" answer is only as good as the payment's capacity. */
/** @type {HoldReason[]} */
const ANSWERABLE = ['refund_mismatch', 'refund_after_release', 'refund_unknown', 'refund_repeated'];

/** The answers that say "this money is not ours to book". */
const OUTSIDE = ['recorded_elsewhere', 'not_refunded'];

/** The outside answer a resolved review holds, as a snapshot to keep when the review is opened again for another report (or null).
 * @param {{ gateway: string, date: string, reason: HoldReason, reference: string }} key
 * @param {import('mongoose').ClientSession} session */
async function answerOf(key, session) {
  const was = await ReconException.findOne({ ...key, status: 'resolved' }).session(session);
  return was ? answerSnapshot(was) : null;
}

/**
 * @param {{ gatewayRef?: string | null, actual?: number | null, actualCurrency?: string | null, outcome?: string | null,
 *   reports?: Array<{ amount?: number | null, currency?: string | null }> | null, resolvedAt?: Date | null,
 *   resolvedBy?: string | null }} was
 */
function answerSnapshot(was) {
  if (!was.outcome || !OUTSIDE.includes(was.outcome)) return null;
  return {
    gatewayRef: was.gatewayRef,
    actual: was.actual,
    actualCurrency: was.actualCurrency,
    reports: reportsOf(was).map(({ amount, currency }) => ({ amount, currency })),
    outcome: was.outcome,
    resolvedAt: was.resolvedAt,
    resolvedBy: was.resolvedBy,
  };
}

/**
 * Opens an exception for an item, unless one is already open for it. The unique key includes the day, so an exception a human
 * resolved earlier today is reopened rather than silently kept resolved, and one open from another day is not duplicated.
 * @param
 *   {{ merchantId: unknown, gateway: string, reason: HoldReason, reference: string, expected?: number | null, actual?: number,
 *     expectedCurrency?: string, actualCurrency?: string, note: string, paymentId?: unknown, gatewayRef?: string }}
 *   spec
 * @param {import('mongoose').ClientSession} session
 */
export async function openOnce(spec, session) {
  const { gateway, reason, reference } = spec;
  const merchantId = new mongoose.Types.ObjectId(String(spec.merchantId));
  const figures = { amount: spec.actual ?? null, currency: spec.actualCurrency ?? null };
  const open = await ReconException.findOne({
    merchantId,
    reason,
    reference,
    status: 'open',
  }).session(session);
  if (open) return addReport(open, figures, spec, session);
  const date = new Date().toISOString().slice(0, 10);
  const answered = await answerOf({ gateway, date, reason, reference }, session);
  await ReconException.updateOne(
    { gateway, date, reason, reference },
    {
      ...(answered ? { $push: { earlier: answered } } : {}),
      $set: {
        status: 'open',
        note: spec.note,
        reports: [{ ...figures, at: new Date() }],
        ...(spec.gatewayRef ? { gatewayRef: spec.gatewayRef } : {}),
        // A reopened review shows what the latest event said, not the figures of the one a person already closed.
        ...(spec.actual === undefined ? {} : { actual: spec.actual }),
        ...(spec.actualCurrency ? { actualCurrency: spec.actualCurrency } : {}),
        ...(spec.paymentId
          ? { paymentId: new mongoose.Types.ObjectId(String(spec.paymentId)) }
          : {}),
      },
      $unset: { resolvedAt: '', outcome: '', resolvedBy: '' },
      $setOnInsert: {
        merchantId,
        expected: spec.expected ?? undefined,
        expectedCurrency: spec.expectedCurrency,
      },
    },
    { upsert: true, session },
  );
  await touchPayment(spec.paymentId, session);
}

/**
 * Written on the payment itself, so a refund reservation or a person's answer (which also write it) and this exception conflict instead of
 * both passing.
 * @param {unknown} paymentId @param {import('mongoose').ClientSession} session
 */
async function touchPayment(paymentId, session) {
  if (paymentId)
    await Payment.updateOne({ _id: paymentId }, { $inc: { reviewVersion: 1 } }, { session });
}

/**
 * A report arrived for a review that is already open. The same figures as the latest change nothing; other figures (another amount, another
 * currency, or older ones again) are kept after the earlier ones, so a person sees all of them in order and chooses which to book.
 * @param {InstanceType<typeof ReconException>} open
 * @param {{ amount: number | null, currency: string | null }} figures
 * @param {{ paymentId?: unknown, actual?: number, actualCurrency?: string }} spec
 * @param {import('mongoose').ClientSession} session
 */
async function addReport(open, figures, spec, session) {
  const known = reportsOf(open);
  // Only a repeat of the LATEST figures is no news: going back to older figures is a new report (and the latest one).
  if (sameFigures(known[known.length - 1], figures)) return;
  const note = `${open.note ?? ''}; the gateway then reported ${figures.amount === null ? 'no amount' : formatAmount(figures.amount, figures.currency)}`;
  await ReconException.updateOne(
    { _id: open._id, status: 'open' },
    {
      $set: {
        reports: [...known, { ...figures, at: new Date() }],
        note,
        ...(spec.actual === undefined ? {} : { actual: spec.actual }),
        ...(spec.actualCurrency ? { actualCurrency: spec.actualCurrency } : {}),
      },
    },
    { session },
  );
  await touchPayment(spec.paymentId ?? open.paymentId, session);
}

/**
 * The open exception of a reason for an item, if any.
 * @param {unknown} merchantId
 * @param {HoldReason} reason
 * @param {string} reference
 * @param {import('mongoose').ClientSession} session
 */
export const openFor = (merchantId, reason, reference, session) =>
  ReconException.findOne({
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
    reason,
    reference,
    status: 'open',
  }).session(session);

/**
 * What is open that must stop refunds on this payment, as its reason (null when nothing is). Read inside the reservation's transaction.
 * @param {unknown} merchantId @param {string} paymentId @param {import('mongoose').ClientSession} [session]
 * @returns {Promise<HoldReason | null>}
 */
export const blockingReason = async (merchantId, paymentId, session) => {
  const open = await ReconException.findOne({
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
    status: 'open',
    $or: [
      { reason: 'dispute_anomaly', reference: paymentId },
      { reason: { $in: BLOCKING }, paymentId: new mongoose.Types.ObjectId(paymentId) },
    ],
  })
    .select('reason')
    .session(session ?? null);
  return open ? /** @type {HoldReason} */ (open.reason) : null;
};

/**
 * A refund the gateway reported under this id has been booked, so every open review about that very id is answered.
 * @param {{ merchantId: unknown, gatewayRef: string, outcome: string, note: string }} what
 * @param {import('mongoose').ClientSession} session
 */
export const closeByGatewayRef = ({ merchantId, gatewayRef, outcome, note }, session) =>
  ReconException.updateMany(
    {
      merchantId: new mongoose.Types.ObjectId(String(merchantId)),
      gatewayRef,
      reason: { $in: ['refund_unknown', 'refund_repeated', 'refund_after_release'] },
      status: 'open',
    },
    { $set: { status: 'resolved', resolvedAt: new Date(), outcome, note } },
    { session },
  );

/**
 * The latest answer a person gave to a review about this very gateway refund, when it was "recorded elsewhere" or "not refunded" (null when
 * there is none).
 * It may sit on a review that was opened again since, in `earlier`.
 * @param {unknown} merchantId @param {unknown} paymentId @param {string} gatewayRef @param {import('mongoose').ClientSession} session
 */
export async function lastOutsideAnswer(merchantId, paymentId, gatewayRef, session) {
  const docs = await ReconException.find({
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
    paymentId: new mongoose.Types.ObjectId(String(paymentId)),
    $or: [{ gatewayRef }, { 'earlier.gatewayRef': gatewayRef }],
  }).session(session);
  const answers = docs.flatMap((d) => [
    ...(d.status === 'resolved' ? [d] : []),
    ...(d.earlier ?? []),
  ]);
  return (
    answers
      .filter((a) => a.gatewayRef === gatewayRef && OUTSIDE.includes(String(a.outcome)))
      .sort((x, y) => Number(y.resolvedAt) - Number(x.resolvedAt))[0] ?? null
  );
}

/**
 * Closes the open exception of a reason for an item, because the situation resolved itself; one write, in the caller's transaction.
 * @param {{ merchantId: unknown, reason: HoldReason, reference: string, outcome: string, note: string }} what
 * @param {import('mongoose').ClientSession} session
 */
export const closeOpen = ({ merchantId, reason, reference, outcome, note }, session) =>
  ReconException.updateOne(
    {
      merchantId: new mongoose.Types.ObjectId(String(merchantId)),
      reason,
      reference,
      status: 'open',
    },
    { $set: { status: 'resolved', resolvedAt: new Date(), outcome, note } },
    { session },
  );

/**
 * Capacity came back on a payment (a refund of ours rejected or released, a dispute won): every "recorded elsewhere" answer about a
 * gateway refund that fits now is stale, because it could be booked here. Each is opened again, in the caller's transaction, and refunds
 * on the payment stop until a person answers it.
 * @param {unknown} merchantId @param {unknown} paymentId @param {import('mongoose').ClientSession} session
 * @returns {Promise<number>} how many answers were opened again
 */
export async function reopenFitting(merchantId, paymentId, session) {
  const payment = await Payment.findOne({
    _id: new mongoose.Types.ObjectId(String(paymentId)),
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
  }).session(session);
  if (!payment) return 0;
  const answered = await ReconException.find({
    merchantId: payment.merchantId,
    paymentId: payment._id,
    status: 'resolved',
    outcome: 'recorded_elsewhere',
    reason: { $in: ANSWERABLE },
  }).session(session);
  let reopened = 0;
  for (const was of answered) {
    const fits = reportsOf(was).find((r) => fitsRefund(payment, r.amount, r.currency));
    if (!fits) continue;
    const left =
      payment.amount -
      (payment.refundedAmount ?? 0) -
      (payment.refundPending ?? 0) -
      (payment.disputedAmount ?? 0);
    await ReconException.updateOne(
      { _id: was._id, status: 'resolved' },
      {
        $push: { earlier: answerSnapshot(was) },
        $set: {
          status: 'open',
          note: `reopened: the payment can take this refund again (${fits.amount} of ${left} paise is refundable), so "recorded elsewhere" no longer holds; ${was.note ?? ''}`,
        },
        $unset: { resolvedAt: '', outcome: '', resolvedBy: '' },
      },
      { session },
    );
    reopened += 1;
  }
  if (reopened > 0)
    await Payment.updateOne({ _id: paymentId }, { $inc: { reviewVersion: 1 } }, { session });
  return reopened;
}

/**
 * What the gateway reported refunding on this payment that no refund of ours carries: each review still open about a refund it made, or
 * answered "recorded elsewhere", with its latest figures. "Not refunded" answers are left out (the person said nothing moved).
 * @param {unknown} merchantId @param {unknown} paymentId @param {import('mongoose').ClientSession} session
 * @returns {Promise<Array<{ amount: number, currency: string | null }>>}
 */
export async function outsideRefunds(merchantId, paymentId, session) {
  const docs = await ReconException.find({
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
    paymentId: new mongoose.Types.ObjectId(String(paymentId)),
    reason: { $in: ['refund_unknown', 'refund_repeated', 'refund_after_release'] },
    $or: [{ status: 'open' }, { status: 'resolved', outcome: 'recorded_elsewhere' }],
  }).session(session);
  return docs.flatMap((d) => {
    const latest = reportsOf(d).at(-1);
    return typeof latest?.amount === 'number'
      ? [{ amount: latest.amount, currency: latest.currency }]
      : [];
  });
}
