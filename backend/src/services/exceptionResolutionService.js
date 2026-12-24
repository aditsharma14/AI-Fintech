// A human closes a reconciliation exception. Holds (a capture or a refund the gateway reported wrongly) need an explicit outcome, which acts on
// the held thing in the SAME audited transaction, so no hold ever needs a database edit to end (audit round 2, items 5 and 6; D89).
import mongoose from 'mongoose';
import { badRequest, conflict } from '../lib/errors.js';
import { Payment } from '../models/payment.js';
import { ReconException } from '../models/reconException.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import { audited } from './auditService.js';
import { releaseReservation } from './refundService.js';
import * as settlement from './settlementService.js';
import * as commands from './gatewayCommands.js';

/** @typedef {import('./actorGuard.js').Actor} Actor */
/** @typedef {import('mongoose').ClientSession} Session */

/** The outcomes a human can choose, per reason. A reason not listed takes no outcome, only a note. */
export const OUTCOMES = /** @type {const} */ ({
  capture_mismatch: ['customer_refunded_at_gateway', 'not_charged'],
  refund_mismatch: ['settle', 'release'],
  refund_after_release: ['book_refund', 'not_refunded', 'recorded_elsewhere'],
});

/** @param {string} reason @param {string | undefined} outcome */
function checkOutcome(reason, outcome) {
  const allowed = /** @type {readonly string[] | undefined} */ (
    OUTCOMES[/** @type {keyof typeof OUTCOMES} */ (reason)]
  );
  if (!allowed) {
    if (outcome !== undefined)
      throw badRequest('This exception takes a note only, not an outcome', 'OUTCOME_NOT_ALLOWED');
    return;
  }
  if (!outcome || !allowed.includes(outcome))
    throw badRequest(`Choose an outcome: ${allowed.join(' or ')}`, 'OUTCOME_REQUIRED');
}

/** @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {Session} session */
async function endHeldCapture(ex, outcome, session) {
  const payment = await paymentRepo.findById(String(ex.merchantId), ex.reference, session);
  if (payment?.captureHold) await settlement.releaseCaptureHold(payment, outcome, session);
}

/**
 * What a person records must still be true: a refund the gateway already settled cannot be "released", and a released one cannot be "settled".
 * @param {{ status: string }} refund @param {string} outcome
 */
function assertStillTrue(refund, outcome) {
  const contradicts =
    (outcome === 'release' && refund.status === 'processed') ||
    (outcome === 'settle' && refund.status === 'failed');
  if (contradicts)
    throw conflict(
      `The refund is already ${refund.status}; "${outcome}" no longer describes it`,
      'REFUND_ALREADY_SETTLED',
    );
}

/**
 * The gateway made a refund we had released: "book_refund" books it (only while the payment can still take it), the other two book nothing.
 * @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {Session} session
 */
async function endRefundAfterRelease(ex, outcome, session) {
  const refund = await refundRepo.findById(ex.reference, session);
  if (!refund || String(refund.merchantId) !== String(ex.merchantId)) return;
  if (refund.status !== 'failed')
    throw conflict(
      `The refund is already ${refund.status}; "${outcome}" no longer describes it`,
      'REFUND_ALREADY_SETTLED',
    );
  if (outcome !== 'book_refund') return;
  const payment = await paymentRepo.findById(
    String(ex.merchantId),
    String(refund.paymentId),
    session,
  );
  if (payment)
    await settlement.rebookReleasedRefund(
      payment,
      refund,
      ex.gatewayRef ?? `manual:${ex._id}`,
      session,
    );
}

/** @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {Session} session @returns {Promise<string | null>} the refund id when it was released (for the command log) */
async function endHeldRefund(ex, outcome, session) {
  const refund = await refundRepo.findById(ex.reference, session);
  if (!refund || String(refund.merchantId) !== String(ex.merchantId)) return null;
  const payment = await paymentRepo.findById(
    String(ex.merchantId),
    String(refund.paymentId),
    session,
  );
  if (!payment) return null;
  const refundId = String(refund._id);
  assertStillTrue(refund, outcome);
  if (outcome === 'settle') {
    // The human confirmed at the gateway that it refunded what we asked: book it through the one refund path, with our own figures as the gateway's.
    await settlement.applyRefundProcessed(
      payment,
      {
        refundId,
        amount: refund.amount,
        gatewayRefundId: refund.gatewayRefundId ?? `manual:${ex._id}`,
      },
      session,
      { amount: refund.amount, currency: payment.currency ?? 'INR' },
    );
  } else {
    await releaseReservation(String(ex.merchantId), refundId, session);
  }
  await refundRepo.clearHold(refundId, session);
  return outcome === 'release' ? refundId : null;
}

/**
 * @param {Actor} actor @param {string} id @param {{ note: string, outcome?: string }} input
 * @returns {Promise<InstanceType<typeof ReconException> | null>} null when there is no such open exception for this merchant
 */
export async function resolveException(actor, id, { note, outcome }) {
  if (!mongoose.isValidObjectId(id)) return null;
  /** @type {string | null} */
  let released = null;
  const done = await audited(actor, 'recon_exception_resolve', async ({ session, record }) => {
    const ex = await ReconException.findOne({
      _id: id,
      merchantId: actor.merchantId,
      status: 'open',
    }).session(session);
    if (!ex) return null;
    checkOutcome(ex.reason, outcome);
    if (ex.reason === 'capture_mismatch') await endHeldCapture(ex, String(outcome), session);
    if (ex.reason === 'refund_mismatch')
      released = await endHeldRefund(ex, String(outcome), session);
    if (ex.reason === 'refund_after_release')
      await endRefundAfterRelease(ex, String(outcome), session);
    // Resolving a hold writes the payment too, so it conflicts with a refund reservation instead of racing it.
    const heldPayment = ex.paymentId ?? (ex.reason === 'dispute_anomaly' ? ex.reference : null);
    if (heldPayment)
      await Payment.updateOne({ _id: heldPayment }, { $inc: { reviewVersion: 1 } }, { session });
    ex.set({ status: 'resolved', note, outcome, resolvedAt: new Date() });
    await ex.save({ session });
    await record({
      action: 'reconciliation.resolve',
      target: { type: 'reconciliation_exception', id: String(ex._id) },
      before: { status: 'open', reason: ex.reason, reference: ex.reference },
      after: { status: 'resolved', outcome: outcome ?? null, note },
    });
    return ex;
  });
  if (released) await commands.recordOutcome('create_refund', released, 'rejected');
  return done;
}
