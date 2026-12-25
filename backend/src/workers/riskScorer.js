// Risk scorer: scores payments after creation (off the request path) and stores the advisory result; it never acts on a payment.
import { newTraceId, runWithTrace } from '../lib/trace.js';
import { logger } from '../lib/logger.js';
import * as paymentRepo from '../repositories/paymentRepo.js';

const MIN_HISTORY = 5;
const HISTORY_CAP = 200;

/** Median of a non-empty number list. */
const median = (/** @type {number[]} */ xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Merchant-payment features: repeats per card token / IP, amount vs the merchant's median, first-seen device.
 * All counts are as of the payment's creation, so rescoring later gives the same answer.
 * @param
 *   {{ _id: unknown, amount: number, createdAt: Date, riskContext?: { ipHash?: string | null, deviceHash?: string | null,
 *     tokenHash?: string | null } | null }}
 *   payment
 * @param {string} mid
 */
async function merchantFeatures(payment, mid) {
  const ctx = payment.riskContext;
  const at = payment.createdAt;
  const amounts = await paymentRepo.recentAmounts(mid, payment._id, HISTORY_CAP);
  return {
    tokenVelocity1h: ctx?.tokenHash
      ? await paymentRepo.countHourByHash(mid, 'tokenHash', ctx.tokenHash, at)
      : 0,
    ipVelocity1h: ctx?.ipHash
      ? await paymentRepo.countHourByHash(mid, 'ipHash', ctx.ipHash, at)
      : 0,
    newDevice: ctx?.deviceHash
      ? await paymentRepo.isNewDevice(mid, ctx.deviceHash, at, payment._id)
      : false,
    amountToMedianRatio: amounts.length >= MIN_HISTORY ? payment.amount / median(amounts) : 1,
  };
}

/**
 * @param {{ aiClient: import('../lib/aiClient.js').AiClient, limit?: number, merchantId?: string }} deps
 */
export async function scorePayments(deps) {
  const summary = { scored: 0 };
  for (const payment of await paymentRepo.listUnscored(deps.limit ?? 50, deps.merchantId)) {
    try {
      const mid = String(payment.merchantId);
      const attemptsLastHour = await paymentRepo.countHourEnding(mid, payment.createdAt);
      const f = await merchantFeatures(payment, mid);
      // Continue the trace of the request that created the payment, so AI calls correlate with it.
      const risk = await runWithTrace(payment.traceId ?? newTraceId(), () =>
        deps.aiClient.score({
          amount: payment.amount,
          currency: payment.currency,
          gateway: payment.gateway,
          hourOfDay: payment.createdAt.getUTCHours(),
          attemptsLastHour,
          merchantVelocity1h: attemptsLastHour,
          ...f,
        }),
      );
      const res = await paymentRepo.setRisk(String(payment.merchantId), String(payment._id), risk);
      if (res.modifiedCount === 1) summary.scored += 1;
    } catch (err) {
      logger.warn(
        {
          paymentId: String(payment._id),
          err: { message: err instanceof Error ? err.message : 'unknown' },
        },
        'risk scoring failed',
      );
    }
  }
  return summary;
}
