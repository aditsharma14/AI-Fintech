// Merchant webhook settings and the delivery log (what the dashboard shows).
import { badRequest, notFound } from '../lib/errors.js';
import { assertPublicUrl } from '../lib/ssrf.js';
import { buildPage } from '../lib/pagination.js';
import * as outboxRepo from '../repositories/outboxRepo.js';
import * as endpointRepo from '../repositories/webhookEndpointRepo.js';
import { newEndpointSecret } from '../workers/outboxDispatcher.js';
import { audited } from './auditService.js';

const DEFAULT_OVERLAP_SECONDS = 24 * 3600;

/** Dev/tests may target local servers (http, private); otherwise the URL must resolve only to public addresses (SSRF, D23). */
/** @param {string} url @param {boolean} allowPrivate */
async function assertAllowedUrl(url, allowPrivate) {
  if (!allowPrivate) return assertPublicUrl(url);
  let u;
  try {
    u = new URL(url);
  } catch {
    throw badRequest('URL is not valid', 'INVALID_URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw badRequest('URL must be http(s)', 'INVALID_URL');
}

/**
 * What the audit log keeps about an endpoint: never a secret, only whether an old one is still active.
 * @param {{ url?: string, previousSecretExpiresAt?: Date | null } | null} e
 */
const endpointAudit = (e) =>
  e && { url: e.url, previousSecretActiveUntil: e.previousSecretExpiresAt ?? null };

/**
 * The fields that start a rotation: the old secret stays valid for the overlap.
 * @param {{ secret: string }} existing
 * @param {number} overlapSeconds
 */
const rotationFields = (existing, overlapSeconds) => ({
  secret: newEndpointSecret(),
  previousSecret: overlapSeconds > 0 ? existing.secret : null,
  previousSecretExpiresAt: overlapSeconds > 0 ? new Date(Date.now() + overlapSeconds * 1000) : null,
});

/**
 * @param {import('./auditService.js').Actor} actor
 * @param {{ url: string, rotateSecret?: boolean, overlapSeconds?: number }} input
 * @param {boolean} allowPrivate
 */
export async function setEndpoint(actor, input, allowPrivate) {
  await assertAllowedUrl(input.url, allowPrivate);
  return audited(actor, 'webhook_endpoint_set', async ({ session, record }) => {
    const existing = await endpointRepo.findEndpointIn(actor.merchantId, session);
    const rotating = Boolean(existing && input.rotateSecret);
    const fields = !existing
      ? { secret: newEndpointSecret() }
      : rotating
        ? rotationFields(existing, input.overlapSeconds ?? DEFAULT_OVERLAP_SECONDS)
        : {};
    const doc = await endpointRepo.upsertEndpoint(
      actor.merchantId,
      { url: input.url, ...fields },
      session,
    );
    await record({
      action: rotating ? 'webhook_endpoint.rotate_secret' : 'webhook_endpoint.set',
      target: { type: 'webhook_endpoint', id: String(doc._id) },
      before: endpointAudit(existing),
      after: endpointAudit(doc),
    });
    // The secret is returned only when it was just created or rotated.
    return {
      url: doc.url,
      secret: 'secret' in fields ? fields.secret : null,
      secretPrefix: doc.secret.slice(0, 10),
    };
  });
}

/** @param {string} merchantId */
export async function getEndpoint(merchantId) {
  const doc = await endpointRepo.findEndpoint(merchantId);
  if (!doc) throw notFound('No webhook endpoint configured');
  return { url: doc.url, secretPrefix: doc.secret.slice(0, 10) };
}

/**
 * @param
 * {{ _id: unknown, type: string, status: string, attempts: number, nextAttemptAt?: Date, lastError?: string | null, createdAt?: Date,
 *     aggregateId: string }}
 * e
 */
const eventView = (e) => ({
  id: String(e._id),
  type: e.type,
  paymentId: e.aggregateId,
  status: e.status,
  attempts: e.attempts,
  nextAttemptAt: e.nextAttemptAt,
  lastError: e.lastError ?? null,
  createdAt: e.createdAt,
});

/** @param {string} merchantId @param {{ limit: number, cursor?: string, status?: string }} q */
export async function listDeliveries(merchantId, q) {
  const page = buildPage(
    await outboxRepo.list(merchantId, q.status, q.limit + 1, q.cursor),
    q.limit,
  );
  return { items: page.items.map(eventView), nextCursor: page.nextCursor };
}

/** @param {string} merchantId @param {string} id */
export async function getDelivery(merchantId, id) {
  const event = await outboxRepo.findOne(merchantId, id);
  if (!event) throw notFound('Delivery not found');
  const attempts = await endpointRepo.attemptsFor(merchantId, id);
  return { ...eventView(event), payload: event.payload, attemptLog: attempts };
}

/** Puts a dead-lettered event back in the queue for another round of attempts. @param {string} merchantId @param {string} id */
export async function redeliver(merchantId, id) {
  const event = await outboxRepo.findOne(merchantId, id);
  if (!event) throw notFound('Delivery not found');
  if (event.status !== 'dead')
    throw badRequest('Only dead-lettered deliveries can be redelivered', 'NOT_DEAD');
  await outboxRepo.update(id, {
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(),
    lastError: null,
  });
  return getDelivery(merchantId, id);
}
