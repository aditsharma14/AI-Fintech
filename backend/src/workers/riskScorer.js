// Risk scorer: scores payments after creation (off the request path) and stores the advisory result; it never acts on a payment.
import { newTraceId, runWithTrace } from '../lib/trace.js';
import { logger } from '../lib/logger.js';
import * as paymentRepo from '../repositories/paymentRepo.js';

/**
 * @param {{ aiClient: import('../lib/aiClient.js').AiClient, limit?: number, merchantId?: string }} deps
 */
export async function scorePayments(deps) {
  const summary = { scored: 0 };
  for (const payment of await paymentRepo.listUnscored(deps.limit ?? 50, deps.merchantId)) {
    try {
      const attemptsLastHour = await paymentRepo.countHourEnding(
        String(payment.merchantId),
        payment.createdAt,
      );
      // Continue the trace of the request that created the payment, so AI calls correlate with it.
      const risk = await runWithTrace(payment.traceId ?? newTraceId(), () =>
        deps.aiClient.score({
          amount: payment.amount,
          currency: payment.currency,
          gateway: payment.gateway,
          hourOfDay: payment.createdAt.getUTCHours(),
          attemptsLastHour,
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
