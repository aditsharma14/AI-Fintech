// What every webhook step shares: the limits, the wording of an event that changed nothing, and the types.

export const MAX_ATTEMPTS = 10;

export const ALREADY = 'already_applied';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {NonNullable<Awaited<ReturnType<typeof import('../../repositories/paymentRepo.js').findByGatewayId>>>} PaymentDoc */
/** @typedef {{ amount?: number, currency?: string, reference?: unknown, refundId?: unknown, gatewayPaymentId?: string }} HookData */
/** @typedef {{ status: 'processed'|'deferred'|'ignored', note?: string, merchantId?: unknown }} Outcome */
