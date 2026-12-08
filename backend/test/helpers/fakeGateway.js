// In-process stand-in for the gateway HTTP client (the DB is never faked, only the outside world).

import { AppError } from '../../src/lib/errors.js';

/** @param {{ delay?: Promise<void>, fail?: boolean }} [opts] */
export function fakeGateway(opts = {}) {
  let n = 0;
  /** @type {import('../../src/lib/gatewayClient.js').GatewayClient} */
  const client = {
    async createPayment({ gateway, paymentId }) {
      await opts.delay;
      if (opts.fail) throw new AppError(502, 'GATEWAY_ERROR', 'Payment gateway unavailable');
      n += 1;
      return {
        gatewayPaymentId: `gw_${gateway}_${paymentId}_${n}`,
        checkoutUrl: `http://mockgw/checkout/${n}`,
      };
    },
    async getStatus() {
      return { status: 'pending' };
    },
  };
  return client;
}
