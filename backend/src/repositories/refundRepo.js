// Persistence for refunds; reads are scoped by merchantId (rule 7).
import mongoose from 'mongoose';
import { Refund } from '../models/refund.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Record<string, unknown>} doc @param {Session} session */
export async function create(doc, session) {
  const [refund] = await Refund.create([doc], { session, ordered: true });
  return refund;
}

/** @param {string} id @param {Session} [session] */
export function findById(id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return Refund.findById(id).session(session ?? null);
}

/** Claims a pending refund (pending -> to); null means someone else already settled it. */
/** @param {string} id @param {'processed'|'failed'} to @param {Session} session @param {Record<string, unknown>} [extra] */
export const settle = (id, to, session, extra = {}) =>
  Refund.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: { status: to, ...extra } },
    { new: true, session },
  );

/** @param {string} merchantId @param {string} paymentId */
export const listForPayment = (merchantId, paymentId) =>
  Refund.find({ merchantId, paymentId }).sort({ _id: -1 }).lean();
