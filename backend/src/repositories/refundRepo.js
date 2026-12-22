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

/** Claims an unsettled refund (pending or unknown -> to); null means someone else already settled it. */
/** @param {string} id @param {'processed'|'failed'} to @param {Session} session @param {Record<string, unknown>} [extra] */
export const settle = (id, to, session, extra = {}) =>
  Refund.findOneAndUpdate(
    { _id: id, status: { $in: ['pending', 'unknown'] } },
    { $set: { status: to, ...extra } },
    { new: true, session },
  );

/** @param {string} merchantId @param {string} paymentId */
export const listForPayment = (merchantId, paymentId) =>
  Refund.find({ merchantId, paymentId }).sort({ _id: -1 }).lean();

/** The gateway call may have happened: keep the reservation, let the resolver find out. */
/** @param {string} id */
export const markUnknown = (id) =>
  Refund.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: { status: 'unknown' } },
    { new: true },
  );

/** Refunds nobody has settled for a while: `unknown` ones, and `pending` ones whose request never got an answer (crash). */
/** @param {Date} before @param {number} limit */
export const listUnsettled = (before, limit) =>
  Refund.find({ status: { $in: ['pending', 'unknown'] }, updatedAt: { $lte: before } })
    .sort({ updatedAt: 1 })
    .limit(limit);

/** Bumps updatedAt so a refund we just retried is not picked up again immediately. */
/** @param {string} id */
export const touch = (id) =>
  Refund.updateOne(
    { _id: id, status: { $in: ['pending', 'unknown'] } },
    { $set: { updatedAt: new Date() } },
    { timestamps: false },
  );

/** The auto-refund already reserved for a payment whose capture was never applied, if any. @param {string} merchantId @param {string} paymentId @param {Session} session */
export const findOrphanFor = (merchantId, paymentId, session) =>
  Refund.findOne({ merchantId, paymentId, orphan: true }).session(session ?? null);
