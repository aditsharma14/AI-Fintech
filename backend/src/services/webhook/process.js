// Processing a stored event: dispatch to its handler, retry what could not be applied yet, and flag what never can be.
import mongoose from 'mongoose';
import { withCountedTransaction } from '../../db/transaction.js';
import * as eventRepo from '../../repositories/webhookEventRepo.js';
import * as paymentRepo from '../../repositories/paymentRepo.js';
import * as disputes from '../disputeService.js';
import * as exceptions from '../../repositories/reconExceptionRepo.js';
import { MAX_ATTEMPTS } from './shared.js';
import { onCaptured, onFailed } from './payments.js';
import { onRefundProcessed } from './refunds.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */
/** @typedef {import('./shared.js').HookData} HookData */
/** @typedef {import('./shared.js').Outcome} Outcome */

/**
 * Processes one stored event inside ONE transaction. The first write is the conditional claim, so
 * concurrent copies of the same event conflict there and the loser sees it already finished.
 * @param {string} eventId @returns {Promise<string>} final status
 */
export async function processEvent(eventId) {
  const session = await mongoose.startSession();
  try {
    /** @type {string} */
    let finalStatus = 'noop';
    await withCountedTransaction(session, 'webhook_event', async () => {
      finalStatus = 'noop';
      const event = await eventRepo.claim(eventId, session);
      if (!event) return;
      const outcome = await dispatch(event, session);
      const exhausted = outcome.status === 'deferred' && event.attempts >= MAX_ATTEMPTS;
      finalStatus = exhausted ? 'dead' : outcome.status;
      // A dead event for a known merchant is something a person has to look at; it must not end only as a row nobody reads.
      if (exhausted && outcome.merchantId) await flagDead(event, outcome, session);
      /** @type {Record<string, unknown>} */
      const set = { status: finalStatus, note: outcome.note, merchantId: outcome.merchantId };
      // Exponential backoff for deferred events: 5s, 10s, 20s ... capped at 1h.
      if (outcome.status === 'deferred') {
        set.nextRetryAt = new Date(
          Date.now() + Math.min(5000 * 2 ** (event.attempts - 1), 3600000),
        );
      }
      await eventRepo.finish(eventId, set, session);
    });
    if (finalStatus === 'processed') await retryDeferredFor(eventId);
    return finalStatus;
  } finally {
    await session.endSession();
  }
}

/**
 * @param {{ _id: unknown, gateway: string, type: string, eventId: string, gatewayPaymentId?: string | null }} event
 * @param {{ note?: string, merchantId?: unknown }} outcome
 * @param {Session} session
 */
async function flagDead(event, outcome, session) {
  await exceptions.openOnce(
    {
      merchantId: outcome.merchantId,
      gateway: event.gateway,
      reason: 'webhook_dead',
      reference: event.eventId,
      note: `${event.type} not applied after ${MAX_ATTEMPTS} attempts: ${outcome.note ?? 'deferred'} (payment ${event.gatewayPaymentId ?? 'unknown'})`,
    },
    session,
  );
}

/** After a payment moves forward, events that arrived too early (e.g. refund before capture) can now apply. */
/** @param {string} justProcessedEventId */
async function retryDeferredFor(justProcessedEventId) {
  const event = await eventRepo.findById(justProcessedEventId);
  // Stryker disable next-line ConditionalExpression,OptionalChaining: defensive only; the event was processed a moment ago so it exists and
  // has a payment id
  if (!event?.gatewayPaymentId) return;
  for (const waiting of await eventRepo.listDeferredFor(event.gatewayPaymentId)) {
    // Stryker disable next-line ConditionalExpression: redundant guard; the event just processed is no longer deferred, so the list never
    // contains it
    if (String(waiting._id) !== justProcessedEventId) await processEvent(String(waiting._id));
  }
}

/**
 * Every event type we act on, and what runs for it. Anything else is acknowledged as unknown_type.
 * `docs/gateway-event-matrix.md` has a row for every state against every key here, and a test fails if one is missing.
 */
const HANDLERS = {
  'payment.captured': onCaptured,
  'payment.failed': (
    /** @type {HookData} */ _data,
    /** @type {PaymentDoc} */ p,
    /** @type {Session} */ s,
  ) => onFailed(p, s),
  'refund.processed': onRefundProcessed,
  'dispute.opened': disputes.onOpened,
  'dispute.won': (
    /** @type {HookData} */ d,
    /** @type {PaymentDoc} */ p,
    /** @type {Session} */ s,
  ) => disputes.onClosed('won', d, p, s),
  'dispute.lost': (
    /** @type {HookData} */ d,
    /** @type {PaymentDoc} */ p,
    /** @type {Session} */ s,
  ) => disputes.onClosed('lost', d, p, s),
};

export const HANDLED_EVENTS = Object.keys(HANDLERS);

/** @param {{ type: string, rawBody: string, gateway: string }} event @param {Session} session @returns {Promise<Outcome>} */
async function dispatch(event, session) {
  const data = JSON.parse(event.rawBody).data;
  const payment = await paymentRepo.findByGatewayId(event.gateway, data.gatewayPaymentId, session);
  // Not found yet usually means the webhook beat our own "payment created" write; try again later.
  if (!payment) return { status: 'deferred', note: 'payment_not_found_yet' };
  const merchantId = payment.merchantId;
  // Our own gateway call has not been confirmed yet (timeout in flight); the sweeper will resolve it. Never ignore.
  if (payment.status === 'created' && event.type !== 'refund.processed')
    return { status: 'deferred', note: 'payment_created_not_confirmed', merchantId };
  const handle = HANDLERS[/** @type {keyof typeof HANDLERS} */ (event.type)];
  if (handle) return handle(data, payment, session);
  return { status: 'ignored', note: 'unknown_type', merchantId };
}

/** Worker entry: retries deferred events whose backoff has elapsed. @param {number} [limit] */
export async function retryDueEvents(limit = 50) {
  let count = 0;
  for (const event of await eventRepo.listDue(new Date(), limit)) {
    await processEvent(String(event._id));
    count += 1;
  }
  return count;
}
