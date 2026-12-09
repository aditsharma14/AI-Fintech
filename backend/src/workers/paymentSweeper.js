// Payment sweeper: resolves payments stuck in `created` (gateway call timed out or the process crashed) by asking the gateway.
import { logger } from '../lib/logger.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import { transition } from '../services/paymentStateMachine.js';

const OLDER_THAN_MS = 60 * 1000; // well above the gateway timeout, so the original request is no longer in flight

/**
 * Looks each stale `created` payment up at the gateway by OUR reference (the payment id): found -> pending with the
 * gateway's id; definitely not there -> failed. A lookup that itself fails is retried on the next pass.
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient, olderThanMs?: number, limit?: number }} deps
 */
export async function resolveCreatedPayments(deps) {
  const cutoff = new Date(Date.now() - (deps.olderThanMs ?? OLDER_THAN_MS));
  const summary = { checked: 0, pending: 0, failed: 0 };
  for (const payment of await paymentRepo.listCreatedOlderThan(cutoff, deps.limit ?? 100)) {
    summary.checked += 1;
    const id = String(payment._id);
    const merchantId = String(payment.merchantId);
    try {
      const found = await deps.gatewayClient.findPayment({
        gateway: payment.gateway,
        reference: id,
      });
      if (found.status === 'found') {
        await transition(merchantId, id, 'pending', {
          reason: 'sweeper_found_at_gateway',
          patch: {
            gatewayPaymentId: found.gatewayPaymentId,
            checkoutUrl: found.checkoutUrl,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000),
          },
        });
        summary.pending += 1;
      } else {
        await transition(merchantId, id, 'failed', { reason: 'sweeper_not_at_gateway' });
        summary.failed += 1;
      }
    } catch (err) {
      logger.warn(
        { paymentId: id, err: { message: err instanceof Error ? err.message : 'unknown' } },
        'sweeper could not resolve payment',
      );
    }
  }
  return summary;
}
