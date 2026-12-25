// Helpers every settlement step shares.

/** @typedef {import('mongoose').ClientSession} Session */
/**
 * @typedef
 * {{ _id: unknown, merchantId: unknown, orderId: unknown, gateway?: string, status?: string, currency?: string, amount: number,
 *     refundedAmount?: number | null, refundPending?: number | null, captureHold?: unknown, captureOutcome?: string | null }}
 * PaymentDoc
 */
/** @typedef {{ amount?: unknown, currency?: unknown }} Observed what the gateway says it charged */

/** The currency of a payment; one that never recorded it is in rupees. @param {{ currency?: string }} p */
export const currencyOf = (p) => p.currency ?? 'INR';
