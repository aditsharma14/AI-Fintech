// Read access to disputes, always scoped by merchant; nothing here writes (disputeService owns the writes).
import mongoose from 'mongoose';
import { Dispute } from '../models/dispute.js';

/** @param {string} merchantId @param {{ status?: string }} filters @param {number} limit @param {string} [cursor] */
export function list(merchantId, filters, limit, cursor) {
  /** @type {Record<string, unknown>} */
  const q = { merchantId };
  if (filters.status) q.status = filters.status;
  if (cursor) q._id = { $lt: cursor };
  return Dispute.find(q).sort({ _id: -1 }).limit(limit).lean();
}

/** @param {string} merchantId @param {string} id */
export function findById(merchantId, id) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return Dispute.findOne({ _id: id, merchantId }).lean();
}

/** Money currently held by open disputes. @param {string} merchantId */
export async function totalHeld(merchantId) {
  const [row] = await Dispute.aggregate([
    { $match: { merchantId: new mongoose.Types.ObjectId(merchantId), status: 'opened' } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return row?.total ?? 0;
}
