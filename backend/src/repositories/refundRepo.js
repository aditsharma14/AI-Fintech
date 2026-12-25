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
  // Held refunds (heldAt) wait for a human; leaving them in the queue let a pile of them starve the healthy ones.
  Refund.find({
    status: { $in: ['pending', 'unknown'] },
    heldAt: null,
    updatedAt: { $lte: before },
  })
    .sort({ updatedAt: 1 })
    .limit(limit);

/** Takes a refund out of the resolver's queue until a human decides. @param {string} id @param {Session} session */
export const hold = (id, session) =>
  Refund.updateOne({ _id: id }, { $set: { heldAt: new Date() } }, { session, timestamps: false });

/** Back under the human's decision: the refund is being settled or released. @param {string} id @param {Session} session */
export const clearHold = (id, session) =>
  Refund.updateOne({ _id: id }, { $unset: { heldAt: '' } }, { session, timestamps: false });

/** Bumps updatedAt so a refund we just retried is not picked up again immediately. */
/** @param {string} id */
export const touch = (id) =>
  Refund.updateOne(
    { _id: id, status: { $in: ['pending', 'unknown'] } },
    { $set: { updatedAt: new Date() } },
    { timestamps: false },
  );

/**
 * The auto-refund already reserved for a payment whose capture was never applied, if any.
 * @param {string} merchantId
 * @param {string} paymentId
 * @param {Session} session
 */
export const findOrphanFor = (merchantId, paymentId, session) =>
  Refund.findOne({ merchantId, paymentId, orphan: true }).session(session ?? null);

/**
 * The refund the gateway knows under this id, if we have one: ids are unique within one gateway (rows from before the gateway was recorded
 * count for any).
 * @param {string} merchantId @param {string} gatewayRefundId @param {Session} session @param {string} [gateway]
 */
export const findByGatewayId = (merchantId, gatewayRefundId, session, gateway) =>
  Refund.findOne({
    merchantId,
    gatewayRefundId,
    ...(gateway ? { $or: [{ gateway }, { gateway: { $exists: false } }] } : {}),
  }).session(session ?? null);

/**
 * Remembers the id the gateway gave our own request, so a later report of that id finds the refund it belongs to. A taken id is left alone
 * (the index refuses it).
 * @param {string} id @param {string} gateway @param {string} gatewayRefundId
 */
export const noteGatewayId = (id, gateway, gatewayRefundId) =>
  Refund.updateOne(
    { _id: id, status: { $in: ['pending', 'unknown'] }, gatewayRefundId: null },
    { $set: { gateway, gatewayRefundId } },
    { timestamps: false },
  ).catch((err) => {
    if (err?.code !== 11000) throw err;
  });

/**
 * A refund we released or saw rejected, which the gateway turned out to have made: back to pending, at the amount the gateway really moved,
 * so it can be settled through the one refund path.
 * @param {string} id
 * @param {number} amount
 * @param {Session} session
 */
export const reopen = (id, amount, session) =>
  Refund.findOneAndUpdate(
    { _id: id, status: 'failed' },
    { $set: { status: 'pending', amount }, $unset: { heldAt: '' } },
    { new: true, session },
  );
