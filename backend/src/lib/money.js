// Money helpers: amounts are integer paise (safe-integer Numbers); decimals are never accepted (rule 1).
import { z } from 'zod';

export const CURRENCY = 'INR';

/** Zod schema for a positive paise amount; rejects floats, strings and unsafe integers. */
export const paiseSchema = z
  .number()
  .int()
  .positive()
  .refine(Number.isSafeInteger, 'amount too large');

/**
 * An amount in words a person reads on a screen: rupees as ₹1,234.50, any other currency as 12.50 USD; a missing currency says so. Display
 * only, never parsed back.
 * @param {number} paise @param {string | undefined | null} currency
 */
export function formatAmount(paise, currency) {
  const n = new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(paise / 100);
  if (currency === 'INR') return `₹${n}`;
  return `${n} ${currency ?? '(no currency)'}`;
}

/**
 * What a payment can still refund: what was captured, less what is refunded, reserved for a refund in flight, or held by a dispute.
 * @param {{ amount: number, refundedAmount?: number | null, refundPending?: number | null, disputedAmount?: number | null }} p
 */
export const refundableLeft = (p) =>
  p.amount - (p.refundedAmount ?? 0) - (p.refundPending ?? 0) - (p.disputedAmount ?? 0);
