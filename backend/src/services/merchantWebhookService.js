// Merchant webhook settings and the delivery log (what the dashboard shows).
import { badRequest, notFound } from '../lib/errors.js';
import { buildPage } from '../lib/pagination.js';
import * as outboxRepo from '../repositories/outboxRepo.js';
import * as endpointRepo from '../repositories/webhookEndpointRepo.js';
import { newEndpointSecret } from '../workers/outboxDispatcher.js';

/** Blocks obviously internal targets (SSRF) unless the deployment explicitly allows them (dev/tests). */
/** @param {string} url @param {boolean} allowPrivate */
function assertAllowedUrl(url, allowPrivate) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw badRequest('URL must be http(s)', 'INVALID_URL');
  const host = u.hostname;
  const privateHost =
    /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1)/.test(
      host,
    );
  if (!allowPrivate && (privateHost || u.protocol === 'http:'))
    throw badRequest('URL must be a public https address', 'INVALID_URL');
}

/** @param {string} merchantId @param {{ url: string, rotateSecret?: boolean }} input @param {boolean} allowPrivate */
export async function setEndpoint(merchantId, input, allowPrivate) {
  assertAllowedUrl(input.url, allowPrivate);
  const existing = await endpointRepo.findEndpoint(merchantId);
  const secret = !existing || input.rotateSecret ? newEndpointSecret() : null;
  const doc = await endpointRepo.upsertEndpoint(merchantId, {
    url: input.url,
    ...(secret && { secret }),
  });
  // The secret is returned only when it was just created or rotated.
  return { url: doc.url, secret, secretPrefix: doc.secret.slice(0, 10) };
}

/** @param {string} merchantId */
export async function getEndpoint(merchantId) {
  const doc = await endpointRepo.findEndpoint(merchantId);
  if (!doc) throw notFound('No webhook endpoint configured');
  return { url: doc.url, secretPrefix: doc.secret.slice(0, 10) };
}

/** @param {{ _id: unknown, type: string, status: string, attempts: number, nextAttemptAt?: Date, lastError?: string | null, createdAt?: Date, aggregateId: string }} e */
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
