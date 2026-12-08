// Persistence for payments; the only code that writes `status` is conditionalUpdate (called by the state machine).
import mongoose from 'mongoose';
import { Payment } from '../models/payment.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Record<string, unknown>} doc @param {Session} [session] */
export async function create(doc, session) {
  const [payment] = await Payment.create([doc], { session, ordered: true });
  return payment;
}

/** @param {string} merchantId @param {string} id @param {Session} [session] */
export function findById(merchantId, id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return Payment.findOne({ _id: id, merchantId }).session(session ?? null);
}

/**
 * Compare-and-set on (status, version): matches only if nobody changed the payment since it was read.
 * @param {{ merchantId: string, id: string, fromStatus: string, version: number, set: Record<string, unknown>, history: Record<string, unknown> }} u
 * @param {Session} session
 */
export const conditionalUpdate = (u, session) =>
  Payment.findOneAndUpdate(
    { _id: u.id, merchantId: u.merchantId, status: u.fromStatus, version: u.version },
    { $set: u.set, $inc: { version: 1 }, $push: { history: u.history } },
    { new: true, session },
  );

/**
 * @param {string} merchantId
 * @param {{ status?: string, gateway?: string, orderId?: string, from?: Date, to?: Date }} f
 * @param {number} limit @param {string | undefined} before
 */
export function list(merchantId, f, limit, before) {
  /** @type {Record<string, unknown>} */
  const filter = { merchantId };
  if (f.status) filter.status = f.status;
  if (f.gateway) filter.gateway = f.gateway;
  if (f.orderId) filter.orderId = f.orderId;
  if (f.from || f.to)
    filter.createdAt = { ...(f.from && { $gte: f.from }), ...(f.to && { $lte: f.to }) };
  if (before) filter._id = { $lt: before };
  return Payment.find(filter).sort({ _id: -1 }).limit(limit).lean();
}

/** Non-tenant lookups are only for gateway callbacks, where the payment itself identifies the merchant. */
/** @param {string} gateway @param {string} gatewayPaymentId @param {Session} [session] */
export const findByGatewayId = (gateway, gatewayPaymentId, session) =>
  Payment.findOne({ gateway, gatewayPaymentId }).session(session ?? null);
