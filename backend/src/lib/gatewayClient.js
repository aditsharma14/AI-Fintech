// HTTP client for the (mock) gateways; the only place the API talks to a gateway.
import { AppError } from './errors.js';

/**
 * @typedef {{
 *   createPayment(input: { gateway: string, paymentId: string, amount: number, currency: string }): Promise<{ gatewayPaymentId: string, checkoutUrl: string }>,
 *   getStatus(gateway: string, gatewayPaymentId: string): Promise<{ status: string }>,
 *   createRefund(input: { gateway: string, gatewayPaymentId: string, amount: number, reference: string }): Promise<{ refundId: string }>,
 * }} GatewayClient
 */

/** @param {{ MOCKGW_URL: string, GATEWAY_TIMEOUT_MS: number }} config @returns {GatewayClient} */
export function createGatewayClient(config) {
  /** @param {string} path @param {RequestInit} [init] */
  async function call(path, init) {
    try {
      const res = await fetch(`${config.MOCKGW_URL}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(config.GATEWAY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`gateway responded ${res.status}`);
      return await res.json();
    } catch {
      // Gateway internals are not leaked to API clients.
      throw new AppError(502, 'GATEWAY_ERROR', 'Payment gateway unavailable');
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
    getStatus: (gateway, gatewayPaymentId) =>
      call(`/gateways/${gateway}/status/${encodeURIComponent(gatewayPaymentId)}`),
  };
}
