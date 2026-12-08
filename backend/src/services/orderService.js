// Order rules: create and read orders for one merchant.
import { notFound } from '../lib/errors.js';
import { buildPage } from '../lib/pagination.js';
import * as orderRepo from '../repositories/orderRepo.js';

/** @param {{ _id: unknown, amount: number, currency: string, receipt?: string | null, status: string, createdAt?: Date }} o */
export const orderView = (o) => ({
  id: String(o._id),
  amount: o.amount,
  currency: o.currency,
  receipt: o.receipt ?? null,
  status: o.status,
  createdAt: o.createdAt,
});

/** @param {string} merchantId @param {{ amount: number, receipt?: string }} input */
export async function createOrder(merchantId, input) {
  return orderView(
    await orderRepo.create({ merchantId, amount: input.amount, receipt: input.receipt }),
  );
}

/** @param {string} merchantId @param {string} id */
export async function getOrder(merchantId, id) {
  const order = await orderRepo.findById(merchantId, id);
  if (!order) throw notFound('Order not found');
  return orderView(order);
}

/** @param {string} merchantId @param {{ limit: number, cursor?: string }} q */
export async function listOrders(merchantId, q) {
  const page = buildPage(await orderRepo.list(merchantId, q.limit + 1, q.cursor), q.limit);
  return { items: page.items.map(orderView), nextCursor: page.nextCursor };
}
