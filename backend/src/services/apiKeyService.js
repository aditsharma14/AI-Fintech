// API key rules: generate once-shown secrets, list safe metadata, scope, rotate with an overlap window, revoke, authenticate.
import mongoose from 'mongoose';
import { notFound } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { DEFAULT_KEY_SCOPES } from '../lib/permissions.js';
import * as repo from '../repositories/apiKeyRepo.js';
import { audited } from './auditService.js';

const KEY_PREFIX = 'ak_';
export const MAX_OVERLAP_SECONDS = 7 * 24 * 3600;
export const DEFAULT_OVERLAP_SECONDS = 24 * 3600;

/** @typedef {import('./auditService.js').Actor} Actor */
/**
 * @typedef
 * {{ _id: unknown, name: string, prefix: string, scopes?: string[], createdAt?: Date, revokedAt?: Date | null, expiresAt?: Date | null }}
 * KeyDoc
 */

/** @param {KeyDoc} k */
const view = (k) => ({
  id: String(k._id),
  name: k.name,
  prefix: k.prefix,
  scopes: k.scopes?.length ? k.scopes : DEFAULT_KEY_SCOPES,
  createdAt: k.createdAt,
  revoked: Boolean(k.revokedAt),
  expiresAt: k.expiresAt ?? null,
});

/** What the audit log keeps about a key: metadata only, never the secret or its hash. @param {KeyDoc} k */
const auditView = (k) => ({
  name: k.name,
  prefix: k.prefix,
  scopes: view(k).scopes,
  revoked: Boolean(k.revokedAt),
  expiresAt: k.expiresAt ?? null,
});

/**
 * @param {string} name
 * @param {string[]} scopes
 * @returns {{ secret: string, data: { name: string, prefix: string, keyHash: string, scopes: string[] } }}
 */
function newKey(name, scopes) {
  const secret = KEY_PREFIX + randomToken(24);
  return { secret, data: { name, prefix: secret.slice(0, 8), keyHash: sha256(secret), scopes } };
}

/** @param {Actor} actor @param {{ name: string, scopes?: string[] }} input */
export async function createKey(actor, input) {
  const { secret, data } = newKey(input.name, input.scopes ?? DEFAULT_KEY_SCOPES);
  return audited(actor, 'api_key_create', async ({ session, record }) => {
    const doc = await repo.create({ merchantId: actor.merchantId, ...data }, session);
    await record({
      action: 'api_key.create',
      target: { type: 'api_key', id: String(doc._id) },
      after: auditView(doc),
    });
    // `secret` is returned exactly once; only its hash is persisted.
    return { ...view(doc), secret };
  });
}

/** @param {string} merchantId */
export async function listKeys(merchantId) {
  return (await repo.listByMerchant(merchantId)).map(view);
}

/** @param {Actor} actor @param {string} id */
export async function revokeKey(actor, id) {
  // Another merchant's key id yields the same 404 as a missing one.
  if (!mongoose.isValidObjectId(id)) throw notFound('API key not found');
  await audited(actor, 'api_key_revoke', async ({ session, record }) => {
    const before = await repo.revoke(actor.merchantId, id, session);
    if (!before) throw notFound('API key not found');
    await record({
      action: 'api_key.revoke',
      target: { type: 'api_key', id },
      before: auditView(before),
      after: { ...auditView(before), revoked: true },
    });
  });
}

/**
 * Issues a replacement with the same name and scopes; the old key keeps working for `overlapSeconds` so callers can switch
 * without downtime (0 retires it at once).
 * @param {Actor} actor @param {string} id @param {{ overlapSeconds?: number }} input
 */
export async function rotateKey(actor, id, input) {
  if (!mongoose.isValidObjectId(id)) throw notFound('API key not found');
  const overlap = input.overlapSeconds ?? DEFAULT_OVERLAP_SECONDS;
  return audited(actor, 'api_key_rotate', async ({ session, record }) => {
    const old = await repo.findActive(actor.merchantId, id, session);
    if (!old) throw notFound('API key not found');
    const scopes = old.scopes?.length ? old.scopes : DEFAULT_KEY_SCOPES;
    const { secret, data } = newKey(old.name, scopes);
    const fresh = await repo.create({ merchantId: actor.merchantId, ...data }, session);
    const expiresAt = new Date(Date.now() + overlap * 1000);
    await repo.expireAt(
      actor.merchantId,
      id,
      { expiresAt, replacedBy: String(fresh._id) },
      session,
    );
    await record({
      action: 'api_key.rotate',
      target: { type: 'api_key', id },
      before: auditView(old),
      after: { ...auditView(old), expiresAt, replacedBy: String(fresh._id) },
    });
    return { ...view(fresh), secret, replaces: id };
  });
}

/** @param {string} secret @returns {Promise<{ merchantId: string, keyId: string, scopes: string[] } | null>} */
export async function authenticateKey(secret) {
  const key = await repo.findActiveByHash(sha256(secret));
  if (!key) return null;
  return {
    merchantId: String(key.merchantId),
    keyId: String(key._id),
    scopes: key.scopes?.length ? key.scopes : DEFAULT_KEY_SCOPES,
  };
}
