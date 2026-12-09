// In-process stand-in for the gateway HTTP client (the DB is never faked, only the outside world).

import { GatewayError } from '../../src/lib/errors.js';

/** @param {{ delay?: Promise<void>, fail?: boolean | 'unknown', failRefunds?: boolean }} [opts] */
export function fakeGateway(opts = {}) {
  let n = 0;
  /** @type {Map<string, string>} */
  const statuses = new Map();
  /** Refunds the fake gateway has really processed, keyed by our reference (dedupes like a real gateway). */
  /** @type {Map<string, { refundId: string, amount: number }>} */
  const refunds = new Map();
  /** @type {'ok' | 'reject' | 'timeout_after_processing' | 'timeout_before_processing'} */
  let refundMode = opts.failRefunds ? 'reject' : 'ok';
  /** @type {import('../../src/lib/gatewayClient.js').GatewayClient} */
  const client = {
    async createPayment({ gateway, paymentId }) {
      await opts.delay;
      if (opts.fail) throw new GatewayError(opts.fail === 'unknown' ? 'unknown' : 'rejected');
      n += 1;
      return {
        gatewayPaymentId: `gw_${gateway}_${paymentId}_${n}`,
        checkoutUrl: `http://mockgw/checkout/${n}`,
      };
    },
    async createRefund({ reference, amount }) {
      if (refundMode === 'reject') throw new GatewayError('rejected');
      if (refundMode === 'timeout_before_processing') throw new GatewayError('unknown');
      if (!refunds.has(reference)) refunds.set(reference, { refundId: `gwr_${reference}`, amount });
      if (refundMode === 'timeout_after_processing') throw new GatewayError('unknown');
      return { refundId: `gwr_${reference}` };
    },
    async getRefundStatus({ reference }) {
      const r = refunds.get(reference);
      return r ? { status: 'processed', refundId: r.refundId } : { status: 'not_found' };
    },
    async getStatus(_gateway, gatewayPaymentId) {
      return { status: statuses.get(gatewayPaymentId) ?? 'pending' };
    },
  };
  return Object.assign(client, {
    /** Lets a test decide what the "gateway" answers when polled. */
    refunds,
    setRefundMode: (/** @type {typeof refundMode} */ m) => {
      refundMode = m;
    },
    setStatus: (/** @type {string} */ id, /** @type {string} */ status) => statuses.set(id, status),
  });
}
