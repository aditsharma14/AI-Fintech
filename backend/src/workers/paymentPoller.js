// Poller: asks the gateway about payments stuck in pending, applies the answer, expires after 15 minutes.
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { logger } from '../lib/logger.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as settlement from '../services/settlementService.js';

const POLL_AFTER_MS = 60 * 1000;
const EXPIRE_AFTER_MS = 15 * 60 * 1000;

/** @typedef {{ status: string, amount?: number, currency?: string }} GatewayView */

/**
 * What the gateway says now, or 'pending' when it cannot be asked (retried next pass).
 * @returns {Promise<GatewayView>}
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient }} deps
 * @param {InstanceType<typeof import('../models/payment.js').Payment>} candidate
 */
async function gatewayStatusOf(deps, candidate) {
  try {
    return await deps.gatewayClient.getStatus(
      candidate.gateway,
      String(candidate.gatewayPaymentId),
    );
  } catch {
    logger.warn({ paymentId: String(candidate._id) }, 'gateway status poll failed');
    return { status: 'pending' };
  }
}

/** @param {string} gatewayStatus @param {boolean} tooOld @returns {'captured'|'failed'|'expired'|null} */
function outcomeFor(gatewayStatus, tooOld) {
  if (gatewayStatus === 'captured' || gatewayStatus === 'failed') return gatewayStatus;
  return tooOld || gatewayStatus === 'expired' ? 'expired' : null;
}

/**
 * One poll pass. Safe to run concurrently with webhooks: the state machine rejects a second application.
 * @param
 *   {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient, now?: () => number, pollAfterMs?: number, expireAfterMs?: number }}
 *   deps
 */
export async function pollPendingPayments(deps) {
  const now = deps.now ?? Date.now;
  const candidates = await paymentRepo.listPendingOlderThan(
    new Date(now() - (deps.pollAfterMs ?? POLL_AFTER_MS)),
    100,
  );
  const summary = { checked: 0, captured: 0, failed: 0, expired: 0 };
  for (const candidate of candidates) {
    summary.checked += 1;
    const tooOld = now() - candidate.createdAt.getTime() >= (deps.expireAfterMs ?? EXPIRE_AFTER_MS);
    const view = await gatewayStatusOf(deps, candidate);
    const outcome = outcomeFor(view.status, tooOld);
    if (outcome && (await applyOutcome(String(candidate._id), outcome, view)))
      summary[outcome] += 1;
  }
  return summary;
}

/**
 * @param {string} paymentId
 * @param {'captured'|'failed'|'expired'} outcome
 * @param {GatewayView} view
 * @returns {Promise<boolean>} true if this call applied it
 */
async function applyOutcome(paymentId, outcome, view) {
  const session = await mongoose.startSession();
  try {
    let applied = false;
    await withCountedTransaction(session, 'poller_outcome', async () => {
      applied = false;
      const payment = await paymentRepo.findByIdAnyMerchant(paymentId, session);
      // A webhook may have settled it since we listed candidates: then there is nothing to do.
      if (!payment || payment.status !== 'pending') return;
      if (outcome === 'captured') {
        // A held (mismatched) capture is not applied: it waits for a human, so it does not count as captured.
        if ((await settlement.capture(payment, session, view)) === 'held') return;
      } else await settlement.close(payment, outcome, `poller_${outcome}`, session);
      applied = true;
    });
    return applied;
  } finally {
    await session.endSession();
  }
}
