// Gateway command reconciler: after a restart, resolves every open outbound call by asking the gateway for OUR reference, then repairs the
// command log.
import { syncCommands } from '../services/gatewayCommands.js';
import { resolveCreatedPayments } from './paymentSweeper.js';
import { resolveRefunds } from './refundResolver.js';

/**
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient, olderThanMs?: number, staleAfterMs?: number }} deps
 */
export async function reconcileGatewayCommands(deps) {
  const payments = await resolveCreatedPayments({
    gatewayClient: deps.gatewayClient,
    olderThanMs: deps.olderThanMs,
  });
  const refunds = await resolveRefunds({
    gatewayClient: deps.gatewayClient,
    staleAfterMs: deps.staleAfterMs,
  });
  const commands = await syncCommands();
  return { payments, refunds, commands };
}
