// In-process stand-in for the gateway HTTP client (the DB is never faked, only the outside world).

import { GatewayError } from '../../src/lib/errors.js';

/** @param {{ delay?: Promise<void>, fail?: boolean | 'unknown', failRefunds?: boolean }} [opts] */
export function fakeGateway(opts = {}) {
  let n = 0;
  /** @type {Map<string, string>} */
  const statuses = new Map();
  /** What the gateway says it charged, per gateway payment id; defaults to what we asked for. */
  /** @type {Map<string, { amount?: number, currency?: string }>} */
  const observed = new Map();
  /** Refunds the fake gateway has really processed, keyed by our reference (dedupes like a real gateway). */
  /** @type {Map<string, { refundId: string, amount: number, currency?: string }>} */
  const refunds = new Map();
  /** Payments the fake gateway really created, keyed by our reference (dedupes like the mock gateway). */
  /** @type {Map<string, { gatewayPaymentId: string, checkoutUrl: string }>} */
  const payments = new Map();
  /** @type {'ok' | 'timeout_after_creating' | 'timeout_before_creating'} */
  let createMode = 'ok';
  /** @type {'ok' | 'reject' | 'timeout_after_processing' | 'timeout_before_processing'} */
  let refundMode = opts.failRefunds ? 'reject' : 'ok';
  /** @type {import('../../src/lib/gatewayClient.js').GatewayClient} */
  const client = {
    async createPayment({ gateway, paymentId, amount, currency }) {
      await opts.delay;
      if (opts.fail) throw new GatewayError(opts.fail === 'unknown' ? 'unknown' : 'rejected');
      if (createMode === 'timeout_before_creating') throw new GatewayError('unknown');
      if (!payments.has(paymentId)) {
        n += 1;
        payments.set(paymentId, {
          gatewayPaymentId: `gw_${gateway}_${paymentId}_${n}`,
          checkoutUrl: `http://mockgw/checkout/${n}`,
        });
        observed.set(`gw_${gateway}_${paymentId}_${n}`, { amount, currency });
      }
      if (createMode === 'timeout_after_creating') throw new GatewayError('unknown');
      return /** @type {{ gatewayPaymentId: string, checkoutUrl: string }} */ (
        payments.get(paymentId)
      );
    },
    async findPayment({ reference }) {
      const p = payments.get(reference);
      return p ? { status: 'found', ...p } : { status: 'not_found' };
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
      return r
        ? {
            status: 'processed',
            refundId: r.refundId,
            amount: r.amount,
            currency: r.currency ?? 'INR',
          }
        : { status: 'not_found' };
    },
    async getStatus(_gateway, gatewayPaymentId) {
      return {
        status: statuses.get(gatewayPaymentId) ?? 'pending',
        ...observed.get(gatewayPaymentId),
      };
    },
  };
  return Object.assign(client, {
    /** Lets a test decide what the "gateway" answers when polled. */
    refunds,
    payments,
    setCreateMode: (/** @type {typeof createMode} */ m) => {
      createMode = m;
    },
    setRefundMode: (/** @type {typeof refundMode} */ m) => {
      refundMode = m;
    },
    /** Makes the gateway report a different amount or currency (or none) than we asked for. */
    setObserved: (
      /** @type {string} */ id,
      /** @type {{ amount?: number, currency?: string }} */ o,
    ) => observed.set(id, o),
    setStatus: (/** @type {string} */ id, /** @type {string} */ status) => statuses.set(id, status),
  });
}
