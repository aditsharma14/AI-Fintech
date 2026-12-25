// A human closes a reconciliation exception. Holds (a capture or a refund the gateway reported wrongly) need an explicit outcome, which
// acts on
// the held thing in the SAME audited transaction, so no hold ever needs a database edit to end (D89).
import mongoose from 'mongoose';
import { badRequest, conflict } from '../lib/errors.js';
import { fitsRefund, formatAmount, refundableLeft } from '../lib/money.js';
import { reportsOf, sameFigures } from '../lib/reviewReports.js';
import { User } from '../models/user.js';
import { Payment } from '../models/payment.js';
import { ReconException } from '../models/reconException.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';
import { audited } from './auditService.js';
import { giveBackReservation, releaseReservation } from './refundService.js';
import * as settlement from './settlementService.js';
import * as commands from './gatewayCommands.js';

/** @typedef {import('./actorGuard.js').Actor} Actor */
/** @typedef {import('mongoose').ClientSession} Session */

/** The outcomes a human can choose, per reason. A reason not listed takes no outcome, only a note. */
export const OUTCOMES = /** @type {const} */ ({
  capture_mismatch: ['customer_refunded_at_gateway', 'not_charged', 'recorded_elsewhere'],
  refund_mismatch: ['settle', 'release', 'book_gateway_amount', 'recorded_elsewhere'],
  refund_after_release: ['book_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_unknown: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_repeated: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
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

/**
 * A person answers what is on the review now: with several reports, they must say how many they saw, and it must be all of them.
 * @param {InstanceType<typeof ReconException>} ex @param {number | undefined} seen
 */
function assertSeenAll(ex, seen) {
  const n = reportsOf(ex).length;
  if (seen === undefined ? n > 1 : seen !== n)
    throw conflict(
      `This review has ${n} reports${seen === undefined ? '' : ` and you saw ${seen}`}: reload it, read them all, and answer again`,
      'REVIEW_CHANGED',
    );
}

/**
 * The figures a booking uses: the only report, or the one the person chose among several (it must be one of them).
 * @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {{ amount: number, currency: string } | undefined} figures
 */
function chosenFigures(ex, outcome, figures) {
  if (!outcome.startsWith('book')) return undefined;
  const reports = reportsOf(ex);
  if (!figures) {
    if (reports.length > 1)
      throw badRequest(
        'Several figures were reported: choose which ones to book',
        'FIGURES_REQUIRED',
      );
    return reports[0];
  }
  const hit = reports.find((r) => sameFigures(r, figures));
  if (!hit)
    throw badRequest('Those figures are not among the reports on this review', 'FIGURES_UNKNOWN');
  return hit;
}

/** @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {Session} session */
async function endHeldCapture(ex, outcome, session) {
  const payment = await paymentRepo.findById(String(ex.merchantId), ex.reference, session);
  if (payment?.captureHold) await settlement.releaseCaptureHold(payment, outcome, session);
}

/**
 * What a person records must still be true: a refund the gateway already settled cannot be "released", and a released one cannot be
 * "settled".
 * @param {{ status: string }} refund @param {string} outcome
 */
function assertStillTrue(refund, outcome) {
  const contradicts =
    (['release', 'recorded_elsewhere'].includes(outcome) && refund.status === 'processed') ||
    (outcome === 'settle' && refund.status === 'failed') ||
    (outcome === 'book_gateway_amount' && refund.status === 'processed');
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
  if (payment) await settlement.rebookReleasedRefund(payment, refund, gatewayFigures(ex), session);
}

/**
 * What the gateway itself reported for this exception: the id, the amount and the currency it moved.
 * @param {InstanceType<typeof ReconException>} ex
 */
const gatewayFigures = (ex) => ({
  gatewayRefundId: ex.gatewayRef ?? `manual:${ex._id}`,
  amount: ex.actual,
  currency: ex.actualCurrency,
});

/**
 * A refund the gateway made that none of our refunds is: "book_external_refund" records it at the gateway's id and amount, within what the
 * payment
 * can still take (else 409 and the review stays open); "not_refunded" books nothing.
 * @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {Session} session
 */
async function endExternalRefund(ex, outcome, session) {
  if (outcome !== 'book_external_refund') return;
  if (!ex.gatewayRef)
    throw conflict(
      'The gateway gave no id for this refund, so it cannot be booked',
      'REFUND_ID_UNKNOWN',
    );
  const payment = ex.paymentId
    ? await paymentRepo.findById(String(ex.merchantId), String(ex.paymentId), session)
    : null;
  if (payment) await settlement.bookExternalRefund(payment, gatewayFigures(ex), session);
}

/**
 * The gateway refunded another amount than we asked: give back the reservation we made and book what the gateway really moved (its currency
 * must
 * be the payment's), so the books show the gateway's figures and the rest stays refundable.
 * @param {InstanceType<typeof ReconException>} ex
 * @param {{ _id: unknown, amount: number, orphan?: boolean | null, merchantId: unknown }} refund
 * @param {Parameters<typeof settlement.rebookReleasedRefund>[0]} payment @param {Session} session
 */
async function bookGatewayAmount(ex, refund, payment, session) {
  await giveBackReservation(String(ex.merchantId), String(refund._id), session);
  await settlement.rebookReleasedRefund(payment, refund, gatewayFigures(ex), session);
}

/**
 * What the person's outcome does to a held refund: book the gateway's figures (from the reservation, or from a request already released),
 * settle it at our own, or give the reservation back.
 * @param {InstanceType<typeof ReconException>} ex
 * @param {{ refund: Parameters<typeof bookGatewayAmount>[1] & { status: string, gatewayRefundId?: string | null },
 *   payment: Parameters<typeof bookGatewayAmount>[2], outcome: string }} what
 * @param {Session} session
 */
async function actOnHeldRefund(ex, { refund, payment, outcome }, session) {
  const refundId = String(refund._id);
  if (outcome === 'book_gateway_amount' && refund.status === 'failed')
    // Released earlier (and the review answered "recorded elsewhere" once): the gateway's money is booked as a released refund.
    await settlement.rebookReleasedRefund(payment, refund, gatewayFigures(ex), session);
  else if (outcome === 'book_gateway_amount') await bookGatewayAmount(ex, refund, payment, session);
  else if (outcome === 'settle')
    // The human confirmed at the gateway that it refunded what we asked: book it through the one refund path, with our own figures as the
    // gateway's.
    await settlement.applyRefundProcessed(
      payment,
      {
        refundId,
        amount: refund.amount,
        gatewayRefundId: ex.gatewayRef ?? refund.gatewayRefundId ?? `manual:${ex._id}`,
      },
      session,
      { amount: refund.amount, currency: payment.currency ?? 'INR' },
    );
  else await releaseReservation(String(ex.merchantId), refundId, session);
}

/**
 * @param {InstanceType<typeof ReconException>} ex
 * @param {string} outcome
 * @param {Session} session
 * @returns {Promise<string | null>} the refund id when it was released (for the command log)
 */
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
  await actOnHeldRefund(ex, { refund, payment, outcome }, session);
  await refundRepo.clearHold(refundId, session);
  return outcome === 'release' ? refundId : null;
}

/**
 * What each reason does to the held thing when a person closes it. Only a released refund returns an id (for the command log).
 * @type {Record<string, (ex: InstanceType<typeof ReconException>, outcome: string, session: Session) => Promise<string | null | void>>}
 */
const ENDERS = {
  capture_mismatch: endHeldCapture,
  refund_mismatch: endHeldRefund,
  refund_after_release: endRefundAfterRelease,
  refund_unknown: endExternalRefund,
  refund_repeated: endExternalRefund,
};

/** Who closed a review, in words a later review can quote. @param {Actor} actor */
async function whoIs(actor) {
  const user = actor.userId ? await User.findById(actor.userId).select('email') : null;
  return user?.email ?? `API key ${actor.keyId ?? 'unknown'}`;
}

/**
 * The payment as it stands once our own request behind a refund mismatch gives its reservation back (what "recorded elsewhere" would do).
 * @param {InstanceType<typeof ReconException>} ex @param {Session} session
 */
async function paymentWithoutOwnReservation(ex, session) {
  const own =
    ex.reason === 'refund_mismatch' ? await refundRepo.findById(ex.reference, session) : null;
  const paymentId = ex.paymentId ?? own?.paymentId;
  if (!paymentId) return null;
  const payment = await paymentRepo.findById(String(ex.merchantId), String(paymentId), session);
  if (!payment) return null;
  const back = own && !own.orphan && ['pending', 'unknown'].includes(own.status) ? own.amount : 0;
  return { ...payment.toObject(), refundPending: (payment.refundPending ?? 0) - back };
}

/**
 * "Recorded elsewhere" says the money was booked outside this system. If the gateway's refund fits this payment (its currency, within what
 * is left once our own reservation behind it is given back), it could be booked here, so that answer is refused and the person is pointed
 * at the booking.
 * @param {InstanceType<typeof ReconException>} ex @param {string | undefined} outcome @param {Session} session
 */
async function assertNotBookable(ex, outcome, session) {
  if (outcome !== 'recorded_elsewhere' || !ex.reason.startsWith('refund_')) return;
  const payment = await paymentWithoutOwnReservation(ex, session);
  const fits = payment && reportsOf(ex).find((r) => fitsRefund(payment, r.amount, r.currency));
  if (!payment || !fits) return;
  const book = OUTCOMES[/** @type {'refund_unknown'} */ (ex.reason)].find((o) =>
    o.startsWith('book'),
  );
  throw conflict(
    `The gateway's refund of ${formatAmount(Number(fits.amount), fits.currency)} fits this payment (${formatAmount(refundableLeft(payment), fits.currency)} is still refundable), so it can be booked here: choose ${book ?? 'a booking outcome'} instead`,
    'REFUND_COULD_BE_BOOKED',
  );
}

/**
 * Everything a person's answer must satisfy before it acts: an allowed outcome, every report seen, figures that are among the reports, and
 * "recorded elsewhere" only for money that cannot be booked here. The booking then reads the figures the person chose.
 * @param {InstanceType<typeof ReconException>} ex
 * @param {{ outcome?: string, figures?: { amount: number, currency: string }, seen?: number }} answer
 * @param {Session} session
 */
async function checkAnswer(ex, { outcome, figures, seen }, session) {
  checkOutcome(ex.reason, outcome);
  assertSeenAll(ex, seen);
  /** @type {{ amount: number | null, currency: string | null } | undefined} */
  const chosen = chosenFigures(ex, String(outcome), figures);
  await assertNotBookable(ex, outcome, session);
  return chosen;
}

/**
 * Resolving a hold writes the payment too, so it conflicts with a refund reservation instead of racing it.
 * @param {InstanceType<typeof ReconException>} ex @param {Session} session
 */
async function touchHeldPayment(ex, session) {
  const heldPayment = ex.paymentId ?? (ex.reason === 'dispute_anomaly' ? ex.reference : null);
  if (heldPayment)
    await Payment.updateOne({ _id: heldPayment }, { $inc: { reviewVersion: 1 } }, { session });
}

/**
 * @param {Actor} actor @param {string} id
 * @param {{ note: string, outcome?: string, figures?: { amount: number, currency: string }, seen?: number }} input
 * @returns {Promise<InstanceType<typeof ReconException> | null>} null when there is no such open exception for this merchant
 */
export async function resolveException(actor, id, { note, outcome, figures, seen }) {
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
    const chosen = await checkAnswer(ex, { outcome, figures, seen }, session);
    // The booking reads the gateway's figures from the review: they are the ones the person chose.
    if (typeof chosen?.amount === 'number')
      ex.set({ actual: chosen.amount, actualCurrency: chosen.currency ?? undefined });
    released = (await ENDERS[ex.reason]?.(ex, String(outcome), session)) ?? null;
    await touchHeldPayment(ex, session);
    ex.set({
      status: 'resolved',
      note,
      outcome,
      resolvedAt: new Date(),
      resolvedBy: await whoIs(actor),
    });
    await ex.save({ session });
    // What this answer changed (a refund booked or released) may bring capacity back for an older "recorded elsewhere" answer.
    if (ex.paymentId) await exceptions.reopenFitting(ex.merchantId, ex.paymentId, session);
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
