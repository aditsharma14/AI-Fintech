// Persistence for merchant webhook endpoints and the delivery attempt log; signing secrets are encrypted at rest.
import { WebhookEndpoint } from '../models/webhookEndpoint.js';
import { WebhookDelivery } from '../models/webhookDelivery.js';
import { isSealedWith, openSecret, sealSecret, writeKey } from '../lib/secretBox.js';

/**
 * @typedef
 * {{ _id: unknown, merchantId: unknown, url: string, secret: string, previousSecret?: string | null,
 *     previousSecretExpiresAt?: Date | null }}
 * EndpointView
 */

/**
 * A stored endpoint with its secrets decrypted for use; the database value is never changed here.
 * @param {unknown} raw
 * @returns {EndpointView | null}
 */
function opened(raw) {
  if (!raw) return null;
  const doc = /** @type {EndpointView} */ (raw);
  return {
    ...doc,
    secret: openSecret(doc.secret),
    previousSecret: doc.previousSecret ? openSecret(doc.previousSecret) : null,
  };
}

/** @param {string} merchantId */
export const findEndpoint = async (merchantId) =>
  opened(await WebhookEndpoint.findOne({ merchantId }).lean());

/** @param {string} merchantId @param {import('mongoose').ClientSession} [session] */
export const findEndpointIn = async (merchantId, session) =>
  opened(
    await WebhookEndpoint.findOne({ merchantId })
      .session(session ?? null)
      .lean(),
  );

/** @param {string} merchantId @param {Record<string, unknown>} set @param {import('mongoose').ClientSession} [session] */
export async function upsertEndpoint(merchantId, set, session) {
  const sealed = { ...set };
  for (const field of ['secret', 'previousSecret']) {
    if (typeof sealed[field] === 'string') sealed[field] = sealSecret(sealed[field]);
  }
  return /** @type {EndpointView} */ (
    opened(
      await WebhookEndpoint.findOneAndUpdate(
        { merchantId },
        { $set: sealed },
        { upsert: true, returnDocument: 'after', session, lean: true },
      ),
    )
  );
}

/**
 * After a key rotation (or for legacy plaintext rows): rewrites every secret under the current key.
 * A row that already uses the current key is not touched, so a second run changes nothing.
 * @returns {Promise<{ updated: number }>}
 */
export async function reencryptEndpointSecrets() {
  const key = writeKey();
  let updated = 0;
  for (const doc of await WebhookEndpoint.collection.find({}).toArray()) {
    const current = (/** @type {unknown} */ v) => typeof v === 'string' && isSealedWith(v, key);
    const needs = !current(doc.secret) || (doc.previousSecret && !current(doc.previousSecret));
    if (!needs) continue;
    /** @type {Record<string, string>} */
    const set = { secret: sealSecret(openSecret(doc.secret)) };
    if (doc.previousSecret) set.previousSecret = sealSecret(openSecret(doc.previousSecret));
    await WebhookEndpoint.collection.updateOne({ _id: doc._id }, { $set: set });
    updated += 1;
  }
  return { updated };
}

/** @param {Record<string, unknown>} doc */
export const logAttempt = (doc) => WebhookDelivery.create(doc);

/** @param {string} merchantId @param {string} outboxEventId */
export const attemptsFor = (merchantId, outboxEventId) =>
  WebhookDelivery.find({ merchantId, outboxEventId }).sort({ attempt: 1 }).lean();
