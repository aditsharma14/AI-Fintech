// Outbox dispatcher: delivers events to merchant endpoints with signature, backoff retries and a dead-letter state.
import { randomToken } from '../lib/crypto.js';
import { newTraceId, runWithTrace, traceHeaders } from '../lib/trace.js';
import { SIGNATURE_HEADER, signHeader } from '../lib/webhookSignature.js';
import * as outboxRepo from '../repositories/outboxRepo.js';
import * as endpointRepo from '../repositories/webhookEndpointRepo.js';

const LEASE_MS = 60_000;
const TIMEOUT_MS = 5_000;

/** Exponential backoff: base, 2*base, 4*base ... capped at one hour. */
/** @param {number} attempts attempts already made @param {number} baseMs */
export const backoffMs = (attempts, baseMs) => Math.min(baseMs * 2 ** (attempts - 1), 3_600_000);

/**
 * Newest first; the previous secret signs too until its overlap ends.
 * @param {{ secret: string, previousSecret?: string | null, previousSecretExpiresAt?: Date | null }} endpoint
 * @param {number} [nowMs]
 */
export const activeSecrets = (endpoint, nowMs = Date.now()) =>
  endpoint.previousSecret &&
  endpoint.previousSecretExpiresAt &&
  endpoint.previousSecretExpiresAt.getTime() > nowMs
    ? [endpoint.secret, endpoint.previousSecret]
    : [endpoint.secret];

/**
 * @param {{ _id: unknown, merchantId: unknown, type: string, payload: unknown, createdAt?: Date, attempts: number }} event
 * @param {Awaited<ReturnType<typeof endpointRepo.findEndpoint>> & {}} endpoint
 * @param {typeof fetch} fetchImpl
 */
async function send(event, endpoint, fetchImpl) {
  const body = JSON.stringify({
    id: String(event._id),
    type: event.type,
    createdAt: event.createdAt,
    data: event.payload,
  });
  const started = Date.now();
  try {
    const res = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signHeader(activeSecrets(endpoint), body),
        'x-aegis-event-id': String(event._id),
        ...traceHeaders(),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual', // never follow redirects: they could point at internal hosts
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      statusCode: res.status,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message.slice(0, 200) : 'request failed',
      durationMs: Date.now() - started,
    };
  }
}

/** @typedef {{ fetchImpl?: typeof fetch, now?: () => number, baseDelayMs?: number, maxAttempts?: number, batch?: number }} DispatchDeps */

/** @param {{ error?: string, statusCode?: number }} result */
const failureText = (result) => result.error ?? `HTTP ${result.statusCode}`;

/**
 * Writes the attempt's outcome through the claim token, so a worker that stalled past its lease changes nothing.
 * @param {Parameters<typeof outboxRepo.finishClaimed>[0] & { _id: unknown }} event
 * @param {{ ok: boolean, error?: string, statusCode?: number }} result
 * @param {number} attempt
 * @param {DispatchDeps} deps
 * @returns {Promise<'delivered' | 'retried' | 'dead' | 'lost'>}
 */
async function recordOutcome(event, result, attempt, deps) {
  const inc = { attempts: 1 };
  if (result.ok) {
    const won = await outboxRepo.finishClaimed(
      event,
      { status: 'delivered', lastError: null },
      inc,
    );
    return won ? 'delivered' : 'lost';
  }
  if (attempt >= (deps.maxAttempts ?? 6)) {
    const won = await outboxRepo.finishClaimed(
      event,
      { status: 'dead', lastError: failureText(result) },
      inc,
    );
    return won ? 'dead' : 'lost';
  }
  const delay = backoffMs(attempt, deps.baseDelayMs ?? 5000);
  const won = await outboxRepo.finishClaimed(
    event,
    { nextAttemptAt: new Date((deps.now ?? Date.now)() + delay), lastError: failureText(result) },
    inc,
  );
  return won ? 'retried' : 'lost';
}

/**
 * Delivers one claimed event and records the outcome.
 * @param {InstanceType<typeof import('../models/outboxEvent.js').OutboxEvent>} event @param {DispatchDeps} deps
 * @returns {Promise<'delivered' | 'retried' | 'dead' | 'skipped' | 'lost'>} lost: the lease was taken over, nothing was written
 */
async function deliverOne(event, deps) {
  const id = String(event._id);
  const merchantId = String(event.merchantId);
  const endpoint = await endpointRepo.findEndpoint(merchantId);
  if (!endpoint) {
    if (
      !(await outboxRepo.finishClaimed(event, {
        status: 'skipped',
        lastError: 'no webhook endpoint configured',
      }))
    )
      return 'lost';
    return 'skipped';
  }
  const result = await runWithTrace(event.traceId ?? newTraceId(), () =>
    send(event, endpoint, deps.fetchImpl ?? fetch),
  );
  const attempt = event.attempts + 1;
  await endpointRepo.logAttempt({
    merchantId,
    outboxEventId: id,
    attempt,
    url: endpoint.url,
    ...result,
  });
  return recordOutcome(event, result, attempt, deps);
}

/**
 * One dispatch pass over due events.
 * @param {DispatchDeps} [deps]
 */
export async function dispatchOutbox(deps = {}) {
  const now = deps.now ?? Date.now;
  const summary = { delivered: 0, retried: 0, dead: 0, skipped: 0, lost: 0 };
  for (let i = 0; i < (deps.batch ?? 50); i++) {
    const event = await outboxRepo.claimNext(new Date(now()), new Date(now() + LEASE_MS));
    if (!event) break;
    summary[await deliverOne(event, deps)] += 1;
  }
  return summary;
}

export const newEndpointSecret = () => `whsec_${randomToken(24)}`;
