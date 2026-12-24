// Persistence for reconciliation exceptions raised by money paths (holds); one open exception per item, however often the item recurs.
import mongoose from 'mongoose';
import { ReconException } from '../models/reconException.js';
import { Payment } from '../models/payment.js';

/** @typedef {'capture_mismatch' | 'refund_mismatch' | 'dispute_anomaly' | 'webhook_dead' | 'capture_after_manual_refund' | 'refund_after_release' | 'refund_unknown' | 'refund_repeated'} HoldReason */

/** Reasons that stop refunds on the payment they are about while open (dispute_anomaly names the payment as its reference). */
/** @type {Array<'refund_after_release' | 'refund_unknown' | 'refund_repeated'>} */
const BLOCKING = ['refund_after_release', 'refund_unknown', 'refund_repeated'];

/**
 * Opens an exception for an item, unless one is already open for it. The unique key includes the day, so an exception a human
 * resolved earlier today is reopened rather than silently kept resolved, and one open from another day is not duplicated.
 * @param {{ merchantId: unknown, gateway: string, reason: HoldReason, reference: string, expected?: number | null, actual?: number, expectedCurrency?: string, actualCurrency?: string, note: string, paymentId?: unknown, gatewayRef?: string }} spec
 * @param {import('mongoose').ClientSession} session
 */
export async function openOnce(spec, session) {
  const { gateway, reason, reference } = spec;
  const merchantId = new mongoose.Types.ObjectId(String(spec.merchantId));
  if (
    await ReconException.exists({ merchantId, reason, reference, status: 'open' }).session(session)
  )
    return;
  const date = new Date().toISOString().slice(0, 10);
  await ReconException.updateOne(
    { gateway, date, reason, reference },
    {
      $set: {
        status: 'open',
        note: spec.note,
        ...(spec.gatewayRef ? { gatewayRef: spec.gatewayRef } : {}),
        // A reopened review shows what the latest event said, not the figures of the one a person already closed.
        ...(spec.actual === undefined ? {} : { actual: spec.actual }),
        ...(spec.actualCurrency ? { actualCurrency: spec.actualCurrency } : {}),
      },
      $unset: { resolvedAt: '' },
      $setOnInsert: {
        merchantId,
        expected: spec.expected ?? undefined,
        expectedCurrency: spec.expectedCurrency,
        ...(spec.paymentId
          ? { paymentId: new mongoose.Types.ObjectId(String(spec.paymentId)) }
          : {}),
      },
    },
    { upsert: true, session },
  );
  // Written on the payment itself, so a refund reservation (which also writes it) and this exception conflict instead of both passing.
  if (spec.paymentId)
    await Payment.updateOne({ _id: spec.paymentId }, { $inc: { reviewVersion: 1 } }, { session });
}

/**
 * The open exception of a reason for an item, if any. @param {unknown} merchantId @param {HoldReason} reason @param {string} reference @param {import('mongoose').ClientSession} session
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
 * @param {{ merchantId: unknown, gatewayRef: string, outcome: string, note: string }} what @param {import('mongoose').ClientSession} session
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
 * A person already closed a review about this very gateway refund as "recorded elsewhere" or "not refunded": the same report again is not news.
 * @param {unknown} merchantId @param {unknown} paymentId @param {string} gatewayRef @param {import('mongoose').ClientSession} session
 */
export const wasClosedAsOutside = (merchantId, paymentId, gatewayRef, session) =>
  ReconException.exists({
    merchantId: new mongoose.Types.ObjectId(String(merchantId)),
    paymentId: new mongoose.Types.ObjectId(String(paymentId)),
    gatewayRef,
    status: 'resolved',
    outcome: { $in: ['recorded_elsewhere', 'not_refunded'] },
  }).session(session);

/**
 * Closes the open exception of a reason for an item, because the situation resolved itself; one write, in the caller's transaction.
 * @param {{ merchantId: unknown, reason: HoldReason, reference: string, outcome: string, note: string }} what @param {import('mongoose').ClientSession} session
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
