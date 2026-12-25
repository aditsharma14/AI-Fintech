// Persistence for idempotency records; the unique (merchantId, key) index arbitrates concurrent requests.
import { IdempotencyKey } from '../models/idempotencyKey.js';

import { randomUUID } from 'node:crypto';

export const LEASE_MS = 60_000;

/** @returns {Date} */
const leaseEnd = () => new Date(Date.now() + LEASE_MS);

/**
 * Claims the key; returns the owner token that later complete/release calls must present.
 * @param {string} merchantId
 * @param {string} key
 * @param {string} requestHash
 */
export async function begin(merchantId, key, requestHash) {
  const lockToken = randomUUID();
  await IdempotencyKey.create({
    merchantId,
    key,
    requestHash,
    state: 'in_progress',
    lockedUntil: leaseEnd(),
    lockToken,
  });
  return lockToken;
}

/**
 * Takes over an in_progress record whose lease expired (its request crashed). Conditional on the expired lease, so of
 * several concurrent retries exactly one wins; same body only (requestHash is part of the filter).
 * @param {string} merchantId @param {string} key @param {string} requestHash @returns {Promise<string | null>} new token, or null
 */
export async function takeOver(merchantId, key, requestHash) {
  const lockToken = randomUUID();
  const won = await IdempotencyKey.findOneAndUpdate(
    {
      merchantId,
      key,
      requestHash,
      state: 'in_progress',
      lockedUntil: { $lt: new Date(Date.now()) },
    },
    { $set: { lockedUntil: leaseEnd(), lockToken } },
  );
  return won ? lockToken : null;
}

/** @param {string} merchantId @param {string} key */
export const find = (merchantId, key) => IdempotencyKey.findOne({ merchantId, key }).lean();

/** Only the current owner may finish: a slow original whose lease was taken over must not overwrite the new outcome. */
/** @param {string} merchantId @param {string} key @param {string} token @param {{ status: number, body: unknown }} response */
export const complete = (merchantId, key, token, { status, body }) =>
  IdempotencyKey.updateOne(
    { merchantId, key, lockToken: token },
    { $set: { state: 'completed', responseStatus: status, responseBody: body } },
  );

/** @param {string} merchantId @param {string} key @param {string} token */
export const release = (merchantId, key, token) =>
  IdempotencyKey.deleteOne({ merchantId, key, lockToken: token });
