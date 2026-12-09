// HTTP client for the (mock) gateways; the only place the API talks to a gateway.
import { traceHeaders } from './trace.js';
import { GatewayError } from './errors.js';

/**
 * @typedef {{
 *   createPayment(input: { gateway: string, paymentId: string, amount: number, currency: string }): Promise<{ gatewayPaymentId: string, checkoutUrl: string }>,
 *   getStatus(gateway: string, gatewayPaymentId: string): Promise<{ status: string }>,
 *   createRefund(input: { gateway: string, gatewayPaymentId: string, amount: number, reference: string }): Promise<{ refundId: string }>,
 *   findPayment(input: { gateway: string, reference: string }): Promise<{ status: 'found' | 'not_found', gatewayPaymentId?: string, checkoutUrl?: string }>,
 *   getRefundStatus(input: { gateway: string, reference: string }): Promise<{ status: 'processed' | 'not_found', refundId?: string }>,
 * }} GatewayClient
 */

/** @param {{ MOCKGW_URL: string, GATEWAY_TIMEOUT_MS: number }} config @returns {GatewayClient} */
export function createGatewayClient(config) {
  /** @param {string} path @param {RequestInit} [init] @param {boolean} [notFoundIsAnswer] a 404 is data, not an error */
  async function call(path, init, notFoundIsAnswer = false) {
    try {
      const res = await fetch(`${config.MOCKGW_URL}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...traceHeaders() },
        signal: AbortSignal.timeout(config.GATEWAY_TIMEOUT_MS),
      });
      if (notFoundIsAnswer && res.status === 404) return { status: 'not_found' };
      if (res.status >= 400 && res.status < 500) throw new GatewayError('rejected');
      if (!res.ok) throw new GatewayError('unknown');
      return await res.json();
    } catch (err) {
      // Gateway internals are not leaked to API clients. Only an explicit 4xx is a definite "nothing happened".
      throw err instanceof GatewayError ? err : new GatewayError('unknown');
    }
  }
  return {
    createPayment: ({ gateway, paymentId, amount, currency }) =>
      call(`/gateways/${gateway}/payments`, {
        method: 'POST',
        body: JSON.stringify({ reference: paymentId, amount, currency }),
      }),
    createRefund: ({ gateway, gatewayPaymentId, amount, reference }) =>
      call(`/gateways/${gateway}/refunds`, {
        method: 'POST',
        body: JSON.stringify({ gatewayPaymentId, amount, reference }),
      }),
    findPayment: ({ gateway, reference }) =>
      call(
        `/gateways/${gateway}/payments/by-reference/${encodeURIComponent(reference)}`,
        undefined,
        true,
      ),
    getRefundStatus: ({ gateway, reference }) =>
      call(`/gateways/${gateway}/refunds/${encodeURIComponent(reference)}`, undefined, true),
    getStatus: (gateway, gatewayPaymentId) =>
      call(`/gateways/${gateway}/status/${encodeURIComponent(gatewayPaymentId)}`),
  };
}
