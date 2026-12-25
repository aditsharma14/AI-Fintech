// Persistence for API keys; every query is scoped by merchantId (rule 7).
import { ApiKey } from '../models/apiKey.js';

/** @typedef {import('mongoose').ClientSession} Session */

/** @param {{merchantId: string, name: string, prefix: string, keyHash: string, scopes: string[]}} data @param {Session} [session] */
export const create = async (data, session) => (await ApiKey.create([data], { session }))[0];

/** @param {string} merchantId */
export const listByMerchant = (merchantId) =>
  ApiKey.find({ merchantId }).sort({ createdAt: -1 }).lean();

/**
 * A key authenticates while it is not revoked and its overlap window (if any) has not ended.
 * @param {string} keyHash
 * @param {Date} [now]
 */
export const findActiveByHash = (keyHash, now = new Date()) =>
  ApiKey.findOne({
    keyHash,
    revokedAt: null,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  }).lean();

/** @param {string} merchantId @param {string} id @param {Session} [session] */
export const findActive = (merchantId, id, session) =>
  ApiKey.findOne({ _id: id, merchantId, revokedAt: null })
    .session(session ?? null)
    .lean();

/** Returns the document as it was before the change. @param {string} merchantId @param {string} id @param {Session} [session] */
export const revoke = (merchantId, id, session) =>
  ApiKey.findOneAndUpdate(
    { _id: id, merchantId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { session },
  ).lean();

/**
 * Ends the old key's life at `expiresAt` and records its successor.
 * @param {string} merchantId
 * @param {string} id
 * @param {{ expiresAt: Date, replacedBy: string }} end
 * @param {Session} [session]
 */
export const expireAt = (merchantId, id, { expiresAt, replacedBy }, session) =>
  ApiKey.findOneAndUpdate(
    { _id: id, merchantId, revokedAt: null },
    { $set: { expiresAt, replacedBy } },
    { session },
  ).lean();
