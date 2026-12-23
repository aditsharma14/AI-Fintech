// What can still be refunded on a payment: the one rule the API view, the full-refund default and the form all share.

/**
 * Captured minus refunded, minus refunds in flight, minus open or lost disputes (the same rule the reservation enforces).
 * @param {{ amount: number, refundedAmount?: number | null, refundPending?: number | null, disputedAmount?: number | null }} p
 */
export const refundableOf = (p) =>
  Math.max(
    0,
    p.amount - (p.refundedAmount ?? 0) - (p.refundPending ?? 0) - (p.disputedAmount ?? 0),
  );
