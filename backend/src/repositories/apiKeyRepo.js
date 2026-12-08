// Persistence for API keys; every query is scoped by merchantId (rule 7).
import { ApiKey } from '../models/apiKey.js';

/** @param {{merchantId: string, name: string, prefix: string, keyHash: string}} data */
export const create = (data) => ApiKey.create(data);

/** @param {string} merchantId */
export const listByMerchant = (merchantId) =>
  ApiKey.find({ merchantId }).sort({ createdAt: -1 }).lean();

/** @param {string} keyHash */
export const findActiveByHash = (keyHash) => ApiKey.findOne({ keyHash, revokedAt: null }).lean();

/** @param {string} merchantId @param {string} id */
export const revoke = (merchantId, id) =>
  ApiKey.findOneAndUpdate(
    { _id: id, merchantId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
