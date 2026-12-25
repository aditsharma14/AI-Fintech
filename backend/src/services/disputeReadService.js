// Read-only views of disputes for the merchant: the dispute, what it holds, and the payment it sits on.
import { buildPage } from '../lib/pagination.js';
import { refundableOf } from '../lib/refundable.js';
import { notFound } from '../lib/errors.js';
import * as disputeRepo from '../repositories/disputeRepo.js';
import * as paymentRepo from '../repositories/paymentRepo.js';

/**
 * @param
 * {{ _id: unknown, paymentId: unknown, gateway: string, gatewayDisputeId: string, amount: number, status: string,
 *     overcommitted?: boolean, createdAt?: Date, closedAt?: Date | null }}
 * d
 */
export const disputeView = (d) => ({
  id: String(d._id),
  paymentId: String(d.paymentId),
  gateway: d.gateway,
  gatewayDisputeId: d.gatewayDisputeId,
  amount: d.amount,
  status: d.status,
  // Only an open dispute holds money: won gave it back, lost gave it to the cardholder.
  heldAmount: d.status === 'opened' ? d.amount : 0,
  overcommitted: d.overcommitted ?? false,
  createdAt: d.createdAt,
  closedAt: d.closedAt ?? null,
});

/** @param {string} merchantId @param {{ limit: number, cursor?: string, status?: string }} q */
export async function listDisputes(merchantId, q) {
  const { limit, cursor, ...filters } = q;
  const page = buildPage(await disputeRepo.list(merchantId, filters, limit + 1, cursor), limit);
  return {
    items: page.items.map(disputeView),
    nextCursor: page.nextCursor,
    totalHeld: await disputeRepo.totalHeld(merchantId),
  };
}

/** @param {string} merchantId @param {string} id */
export async function getDispute(merchantId, id) {
  const d = await disputeRepo.findById(merchantId, id);
  if (!d) throw notFound('Dispute not found');
  const p = await paymentRepo.findById(merchantId, String(d.paymentId));
  return {
    ...disputeView(d),
    payment: p && {
      id: String(p._id),
      status: p.status,
      currency: p.currency,
      amount: p.amount,
      refundedAmount: p.refundedAmount ?? 0,
      disputedAmount: p.disputedAmount ?? 0,
      refundableAmount: refundableOf(p),
    },
  };
}
