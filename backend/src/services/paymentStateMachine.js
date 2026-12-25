// The ONLY module allowed to change payment.status: explicit transition table + atomic apply (rule 3, 6).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { AppError, conflict, notFound } from '../lib/errors.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as outboxRepo from '../repositories/outboxRepo.js';
import * as ledgerService from './ledgerService.js';

/** @typedef {{ lines: unknown, reference: string, idempotencyKey?: string }} LedgerPosting */
/** @typedef {'created'|'pending'|'captured'|'failed'|'expired'|'partially_refunded'|'refunded'} PaymentStatus */

/** @type {Record<PaymentStatus, readonly PaymentStatus[]>} */
// Stryker disable ArrayDeclaration,StringLiteral,ObjectLiteral: static: evaluated at module load, which the Stryker vitest runner does not
// reload per mutant; pinned by paymentStateMachineUnit.test.js (the legal pairs as a literal) (checked by hand-mutating it, D63)
export const TRANSITIONS = {
  // created -> failed: the gateway definitely never accepted the payment (D20).
  created: ['pending', 'failed'],
  pending: ['captured', 'failed', 'expired'],
  captured: ['partially_refunded', 'refunded'],
  // Another partial refund keeps the status, so it is a legal self-transition.
  partially_refunded: ['partially_refunded', 'refunded'],
  failed: [],
  expired: [],
  refunded: [],
};
// Stryker restore ArrayDeclaration,StringLiteral,ObjectLiteral

/** @param {PaymentStatus} from @param {PaymentStatus} to */
// Stryker disable next-line ArrowFunction: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by paymentStateMachineUnit.test.js (checked by hand-mutating it, D63)
export const canTransition = (from, to) => TRANSITIONS[from]?.includes(to) ?? false;

/** @param {PaymentStatus} from @param {PaymentStatus} to */
export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw new AppError(409, 'INVALID_TRANSITION', `Cannot move payment from ${from} to ${to}`);
  }
}

/**
 * Moves a payment to a new status together with its ledger entry and outbox row, in ONE transaction.
 *
 * Concurrency: the update filters on the status AND version we just read, so of N concurrent callers
 * exactly one matches; the rest fail with 409 (or retry as transient transaction errors) and never double-apply.
 *
 * @param {string} merchantId
 * @param {string} paymentId
 * @param {PaymentStatus} to
 * @param {{
 *   reason: string,
 *   patch?: Record<string, unknown>,
 *   ledger?: LedgerPosting | LedgerPosting[],
 *   session?: import('mongoose').ClientSession,
 * }} opts pass `session` to join the caller's transaction (e.g. webhook processing)
 */
export async function transition(merchantId, paymentId, to, opts) {
  if (opts.session)
    return applyTransition(merchantId, paymentId, to, { ...opts, session: opts.session });
  const session = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof applyTransition>> | undefined} */
    let result;
    await withCountedTransaction(session, 'transition', async () => {
      result = await applyTransition(merchantId, paymentId, to, { ...opts, session });
    });
    if (!result) throw new Error('transition produced no result');
    return result;
  } finally {
    await session.endSession();
  }
}

/**
 * @param {string} merchantId
 * @param {string} paymentId
 * @param {PaymentStatus} to
 * @param {Parameters<typeof transition>[3] & { session: import('mongoose').ClientSession }} opts
 */
async function applyTransition(merchantId, paymentId, to, opts) {
  const session = opts.session;
  const current = await paymentRepo.findById(merchantId, paymentId, session);
  if (!current) throw notFound('Payment not found');
  assertTransition(/** @type {PaymentStatus} */ (current.status), to);

  const updated = await paymentRepo.conditionalUpdate(
    {
      merchantId,
      id: paymentId,
      fromStatus: current.status,
      version: current.version,
      set: { ...opts.patch, status: to },
      history: { from: current.status, to, reason: opts.reason, at: new Date() },
    },
    session,
  );
  if (!updated) throw conflict('Payment was modified concurrently, retry', 'CONCURRENT_UPDATE');

  // Postings run in the same session, so a failing posting rolls the status change back too.
  for (const posting of [opts.ledger ?? []].flat()) {
    await ledgerService.post(merchantId, posting.lines, { ...posting, session });
  }
  await outboxRepo.add(
    {
      merchantId,
      type: `payment.${to}`,
      aggregateId: String(updated._id),
      payload: {
        paymentId: String(updated._id),
        orderId: String(updated.orderId),
        status: to,
        amount: updated.amount,
        currency: updated.currency,
      },
    },
    session,
  );
  return updated;
}
