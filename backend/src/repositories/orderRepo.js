// Persistence for orders; every query is scoped by merchantId (rule 7).
import mongoose from 'mongoose';
import { Order } from '../models/order.js';

/** @param {Record<string, unknown>} doc */
export const create = (doc) => Order.create(doc);

/** @param {string} merchantId @param {string} id @param {import('mongoose').ClientSession} [session] */
export function findById(merchantId, id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return Order.findOne({ _id: id, merchantId }).session(session ?? null);
}

/** @param {string} merchantId @param {number} limit @param {string | undefined} before */
export function list(merchantId, limit, before) {
  /** @type {Record<string, unknown>} */
  const filter = { merchantId };
  if (before) filter._id = { $lt: before };
  return Order.find(filter).sort({ _id: -1 }).limit(limit).lean();
}

/** @param {string} merchantId @param {string} id @param {import('mongoose').ClientSession} session */
export const markPaid = async (merchantId, id, session) =>
  // Conditional so "paid" is set once; false means another payment already paid this order.
  (
    await Order.updateOne(
      { _id: id, merchantId, status: { $ne: 'paid' } },
      { $set: { status: 'paid' } },
      { session },
    )
  ).modifiedCount === 1;
