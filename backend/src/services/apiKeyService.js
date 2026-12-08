// API key rules: generate once-shown secrets, list safe metadata, revoke, authenticate.
import mongoose from 'mongoose';
import { notFound } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import * as repo from '../repositories/apiKeyRepo.js';

const KEY_PREFIX = 'ak_';

/** @param {{ _id: unknown, name: string, prefix: string, createdAt?: Date, revokedAt?: Date | null }} k */
const view = (k) => ({
  id: String(k._id),
  name: k.name,
  prefix: k.prefix,
  createdAt: k.createdAt,
  revoked: Boolean(k.revokedAt),
});

/** @param {string} merchantId @param {string} name */
export async function createKey(merchantId, name) {
  const secret = KEY_PREFIX + randomToken(24);
  const doc = await repo.create({
    merchantId,
    name,
    prefix: secret.slice(0, 8),
    keyHash: sha256(secret),
  });
  // `secret` is returned exactly once; only its hash is persisted.
  return { ...view(doc), secret };
}

/** @param {string} merchantId */
export async function listKeys(merchantId) {
  return (await repo.listByMerchant(merchantId)).map(view);
}

/** @param {string} merchantId @param {string} id */
export async function revokeKey(merchantId, id) {
  // Another merchant's key id yields the same 404 as a missing one.
  if (!mongoose.isValidObjectId(id) || !(await repo.revoke(merchantId, id)))
    throw notFound('API key not found');
}

/** @param {string} secret @returns {Promise<string | null>} merchantId or null */
export async function authenticateKey(secret) {
  const key = await repo.findActiveByHash(sha256(secret));
  return key ? String(key.merchantId) : null;
}
