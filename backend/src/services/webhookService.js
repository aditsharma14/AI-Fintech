// Inbound gateway webhooks: verify, store raw, process exactly once in effect, defer what arrives too early.
import { isDuplicateKey } from '../lib/mongoErrors.js';
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { z } from 'zod';
import { badRequest, notFound, unauthorized } from '../lib/errors.js';
import { GATEWAYS } from '../lib/gateways.js';
import { formatAmount } from '../lib/money.js';
import { incCounter } from '../lib/metrics.js';
import { logger } from '../lib/logger.js';
import { verifySignature } from '../lib/webhookSignature.js';
import { mapRazorpayEvent, verifyRazorpaySignature } from '../lib/razorpay.js';
import { webhookSecretFor } from '../config.js';
import * as eventRepo from '../repositories/webhookEventRepo.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as orderRepo from '../repositories/orderRepo.js';
import { reserveOrphanRefundIn } from './refundService.js';
import * as settlement from './settlementService.js';
import * as disputes from './disputeService.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';

const MAX_ATTEMPTS = 10;

const envelopeSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({ gatewayPaymentId: z.string().min(1) }).passthrough(),
});

/** @typedef {{ status: 'processed'|'deferred'|'ignored', note?: string, merchantId?: unknown }} Outcome */

/**
 * Entry point for POST /webhooks/:gateway. Invalid signatures write nothing at all.
 * @param {import('../config.js').Config} config
 * @param {string} gateway @param {string} rawBody exact bytes as received @param {string | undefined} signature
 */
export async function receive(config, gateway, rawBody, signature) {
  const secret = GATEWAYS.includes(/** @type {never} */ (gateway))
    ? webhookSecretFor(config, gateway)
    : undefined;
  if (!secret) throw notFound('Unknown gateway');
  const check = verifySignature(secret, signature, rawBody);
  if (!check.ok) {
    incCounter('aegis_webhook_signature_rejected_total', { gateway, reason: check.reason });
    logger.warn({ gateway, reason: check.reason }, 'webhook rejected'); // never log the signature itself
    throw unauthorized('Invalid webhook signature');
  }
  let parsed;
  try {
    parsed = envelopeSchema.parse(JSON.parse(rawBody));
  } catch {
    throw badRequest('Malformed webhook payload', 'INVALID_WEBHOOK');
  }

  return ingest(gateway, parsed, rawBody);
}

/**
 * Stores a verified event (a repeat of a known event id is a duplicate) and processes it.
 * @param {string} gateway @param {z.infer<typeof envelopeSchema>} parsed @param {string} rawBody
 */
async function ingest(gateway, parsed, rawBody) {
  let event;
  let duplicate = false;
  try {
    event = await eventRepo.insert({
      gateway,
      eventId: parsed.id,
      type: parsed.type,
      rawBody,
      gatewayPaymentId: parsed.data.gatewayPaymentId,
    });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    duplicate = true;
    event = await eventRepo.findByEventId(gateway, parsed.id);
  }
  if (!event) throw new Error('webhook event vanished');
  // A duplicate of an already-finished event does nothing; one that never finished is simply retried.
  // Either way processEvent() is itself idempotent, which is what makes this exactly-once in effect.
  const result = await processEvent(String(event._id));
  return { duplicate, status: result };
}

/**
 * Entry point for POST /webhooks/razorpay: Razorpay's own signature scheme and event id header, mapped to our event shape.
 * An event type we do not act on is acknowledged and not stored.
 * @param {import('../config.js').Config} config @param {string} rawBody @param {string | undefined} signature @param {string | undefined} eventId
 */
export async function receiveRazorpay(config, rawBody, signature, eventId) {
  const secrets = webhookSecretFor(config, 'razorpay');
  if (!secrets?.length) throw notFound('Unknown gateway');
  const check = verifyRazorpaySignature(secrets, signature, rawBody);
  if (!check.ok) {
    incCounter('aegis_webhook_signature_rejected_total', {
      gateway: 'razorpay',
      reason: check.reason,
    });
    logger.warn({ gateway: 'razorpay', reason: check.reason }, 'webhook rejected');
    throw unauthorized('Invalid webhook signature');
  }
  if (!eventId) throw badRequest('Missing X-Razorpay-Event-Id', 'INVALID_WEBHOOK');
  let mapped;
  try {
    mapped = mapRazorpayEvent(eventId, JSON.parse(rawBody));
  } catch {
    throw badRequest('Malformed webhook payload', 'INVALID_WEBHOOK');
  }
  if (!mapped) return { duplicate: false, status: 'ignored' };
  const parsed = envelopeSchema.safeParse(mapped);
  if (!parsed.success) throw badRequest('Malformed webhook payload', 'INVALID_WEBHOOK');
  // The stored body is the mapped event (what the processor reads); Razorpay's original JSON is not kept.
  return ingest('razorpay', parsed.data, JSON.stringify(mapped));
}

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

/** @param {{ _id: unknown, gateway: string, type: string, eventId: string, gatewayPaymentId?: string | null }} event @param {{ note?: string, merchantId?: unknown }} outcome @param {Session} session */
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
  // Stryker disable next-line ConditionalExpression,OptionalChaining: defensive only; the event was processed a moment ago so it exists and has a payment id
  if (!event?.gatewayPaymentId) return;
  for (const waiting of await eventRepo.listDeferredFor(event.gatewayPaymentId)) {
    // Stryker disable next-line ConditionalExpression: redundant guard; the event just processed is no longer deferred, so the list never contains it
    if (String(waiting._id) !== justProcessedEventId) await processEvent(String(waiting._id));
  }
}

const ALREADY = 'already_applied';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {NonNullable<Awaited<ReturnType<typeof paymentRepo.findByGatewayId>>>} PaymentDoc */
/** @typedef {{ amount?: number, currency?: string, reference?: unknown, refundId?: unknown, gatewayPaymentId?: string }} HookData */

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome | null>} */
async function holdIfMismatched(data, payment, session) {
  const difference = settlement.captureMismatch(payment, data);
  if (!difference) return null;
  await settlement.holdForReview(payment, difference, data, session);
  const kind = difference.startsWith('amount') ? 'amount_mismatch' : 'currency_mismatch';
  return { status: 'ignored', note: `anomaly:${kind}`, merchantId: payment.merchantId };
}

/**
 * A human recorded that the customer was already refunded at the gateway. An automatic refund now could pay twice, so nothing is booked or sent: a person decides.
 * @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>}
 */
async function holdLateCaptureForPerson(payment, session) {
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason: 'capture_after_manual_refund',
      reference: String(payment._id),
      expected: payment.amount,
      actual: payment.amount,
      note: 'the gateway reports a correct capture, but a person already recorded that the customer was refunded at the gateway',
    },
    session,
  );
  return {
    status: 'processed',
    note: 'anomaly:capture_after_manual_refund',
    merchantId: payment.merchantId,
  };
}

/** @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
async function onLateCapture(payment, session) {
  const merchantId = payment.merchantId;
  if (payment.captureOutcome === 'customer_refunded_at_gateway')
    return holdLateCaptureForPerson(payment, session);
  // Late capture (ADR D69): the customer was charged for an attempt we gave up on. Whether or not another payment
  // paid the order, the defined end is book-and-refund, atomically; the payment keeps its terminal status.
  const order = await orderRepo.findById(String(merchantId), String(payment.orderId), session);
  // Stryker disable next-line OptionalChaining: defensive; a payment always has an order, and a missing one would throw here either way
  const duplicate = order?.status === 'paid';
  await reserveOrphanRefundIn(
    session,
    payment,
    duplicate
      ? 'auto: duplicate capture on paid order'
      : `auto: capture after ${payment.status === 'failed' ? 'failure' : 'expiry'}`,
  );
  return {
    status: 'processed',
    note: duplicate ? 'anomaly:duplicate_capture_auto_refund' : 'anomaly:late_capture_auto_refund',
    merchantId,
  };
}

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
async function onCaptured(data, payment, session) {
  const merchantId = payment.merchantId;
  // The same check the poller uses, whatever the payment's status: a mismatch is held and shown to a human, never booked.
  const held = await holdIfMismatched(data, payment, session);
  if (held) return held;
  if (payment.status === 'pending') {
    await settlement.capture(payment, session, data);
    return { status: 'processed', merchantId };
  }
  // "Failed" and then "captured": the customer was charged for an attempt we closed. Same end as after expiry (D69): book it, refund it.
  if (payment.status === 'expired' || payment.status === 'failed')
    return onLateCapture(payment, session);
  return { status: 'ignored', note: ALREADY, merchantId };
}

/** @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
async function onFailed(payment, session) {
  const merchantId = payment.merchantId;
  if (payment.status !== 'pending') return { status: 'ignored', note: ALREADY, merchantId };
  await settlement.close(payment, 'failed', 'gateway_failed', session);
  return { status: 'processed', merchantId };
}

/**
 * A refund event for a refund that is no longer waiting: one we released or saw rejected (the gateway made it after all), or one already
 * processed that the gateway reports again with another id or other figures. Null when it is just a repeat.
 * @param {{ status: string, amount: number, gatewayRefundId?: string | null }} refund @param {PaymentDoc} payment @param {HookData} data
 * @returns {'refund_after_release' | 'refund_repeated' | null}
 */
function settledRefundProblem(refund, payment, data) {
  if (refund.status === 'failed') return 'refund_after_release';
  if (refund.status !== 'processed') return null;
  const stored = refund.gatewayRefundId;
  const otherId =
    Boolean(stored) && !String(stored).startsWith('manual:') && stored !== String(data.refundId);
  const otherFigures =
    data.amount !== refund.amount || data.currency !== (payment.currency ?? 'INR');
  return otherId || otherFigures ? 'refund_repeated' : null;
}

/**
 * The figures of a refund confirmed after release, for the person reading: both amounts, both currencies, and whether it can be booked.
 * @param {PaymentDoc} payment @param {{ amount: number }} refund @param {HookData} data
 */
function releasedRefundText(payment, refund, data) {
  const ours = payment.currency ?? 'INR';
  const made =
    typeof data.amount === 'number'
      ? formatAmount(data.amount, data.currency)
      : 'an unknown amount';
  const base = `the gateway confirmed a refund we had released or seen rejected: we asked for ${formatAmount(refund.amount, ours)}, the gateway made ${made}`;
  if (data.currency !== ours || typeof data.amount !== 'number')
    return `${base}; the figures differ from the payment's, so it cannot be booked as a refund`;
  const left =
    payment.amount -
    (payment.refundedAmount ?? 0) -
    (payment.refundPending ?? 0) -
    (payment.disputedAmount ?? 0);
  return left < data.amount
    ? `${base}; the payment was refunded again and only ${formatAmount(left, ours)} is refundable, so it cannot be booked as a refund`
    : `${base}; it can be booked`;
}

/**
 * What a person reads on the exception.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} reason @param {PaymentDoc} payment @param {{ amount: number } | null} refund @param {HookData} data
 */
function refundProblemText(reason, payment, refund, data) {
  if (reason === 'refund_unknown')
    return 'the gateway reports a refund that none of our refunds match';
  if (reason === 'refund_repeated') return settlement.REPEATED_NOTE;
  return releasedRefundText(payment, /** @type {{ amount: number }} */ (refund), data);
}

/**
 * Which review this refund event belongs to, and under what key. Each gateway refund id has its own review (one booked once), so two ids
 * for one of our refunds do not hide each other; a second id while the first is still waiting is a repeat.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} wanted
 * @param {{ payment: PaymentDoc, refund: { _id: unknown } | null, data: HookData }} what @param {Session} session
 * @returns {Promise<{ reason: 'refund_after_release' | 'refund_unknown' | 'refund_repeated', reference: string }>}
 */
async function refundReview(wanted, { payment, refund, data }, session) {
  const base = String(refund?._id ?? data.reference ?? data.refundId);
  const gw = data.refundId === undefined ? undefined : String(data.refundId);
  if (wanted === 'refund_after_release') {
    const waiting = await exceptions.openFor(payment.merchantId, wanted, base, session);
    if (waiting && waiting.gatewayRef !== gw)
      return { reason: 'refund_repeated', reference: `${base}:${gw}` };
    return { reason: wanted, reference: base };
  }
  // An id the gateway reports for money none of our refunds explains is keyed by payment too: the same id on two payments is two reviews, each blocking its own payment.
  const own = refund ? '' : `:${String(payment._id)}`;
  return { reason: wanted, reference: gw ? `${base}:${gw}${own}` : `${base}${own}` };
}

/**
 * The gateway moved money for a refund we cannot book on our own: open one exception, with the payment named, so refunds on it stop.
 * @param {'refund_after_release' | 'refund_unknown' | 'refund_repeated'} wanted
 * @param {{ payment: PaymentDoc, refund: { _id: unknown, amount: number } | null, data: HookData }} what @param {Session} session @returns {Promise<Outcome>}
 */
async function flagRefund(wanted, { payment, refund, data }, session) {
  // A person already said this very gateway refund was made elsewhere (or not at all): the same report again is not news.
  if (
    data.refundId !== undefined &&
    (await exceptions.wasClosedAsOutside(
      payment.merchantId,
      payment._id,
      String(data.refundId),
      session,
    ))
  )
    return { status: 'ignored', note: ALREADY, merchantId: payment.merchantId };
  const { reason, reference } = await refundReview(wanted, { payment, refund, data }, session);
  await exceptions.openOnce(
    {
      merchantId: payment.merchantId,
      gateway: payment.gateway,
      reason,
      reference,
      paymentId: payment._id,
      gatewayRef: data.refundId === undefined ? undefined : String(data.refundId),
      expected: refund?.amount,
      expectedCurrency: refund ? (payment.currency ?? 'INR') : undefined,
      actual: typeof data.amount === 'number' ? data.amount : undefined,
      actualCurrency: data.currency,
      note: refundProblemText(reason, payment, refund, data),
    },
    session,
  );
  return { status: 'ignored', note: `anomaly:${reason}`, merchantId: payment.merchantId };
}

/**
 * Is this the very refund (same gateway id, amount and currency) we already booked, by the normal path or by a person? Then it is a repeat.
 * @param {PaymentDoc} payment @param {HookData} data @param {Session} session
 */
async function isBooked(payment, data, session) {
  if (data.refundId === undefined) return false;
  const booked = await refundRepo.findByGatewayId(
    String(payment.merchantId),
    String(data.refundId),
    session,
  );
  return (
    booked !== null &&
    String(booked.paymentId) === String(payment._id) &&
    booked.status === 'processed' &&
    booked.amount === data.amount &&
    data.currency === (payment.currency ?? 'INR')
  );
}

/**
 * A repeat of a refund already booked is not news, unless it is the answer to a request of ours still waiting: that request must end (once).
 * @param {{ paymentId: unknown, status: string } | null} refund @param {PaymentDoc} payment @param {HookData} data @param {Session} session
 */
async function isRepeat(refund, payment, data, session) {
  const waiting =
    refund !== null &&
    String(refund.paymentId) === String(payment._id) &&
    ['pending', 'unknown'].includes(refund.status);
  return !waiting && (await isBooked(payment, data, session));
}

/** @param {HookData} data @param {PaymentDoc} payment @param {Session} session @returns {Promise<Outcome>} */
async function onRefundProcessed(data, payment, session) {
  const merchantId = payment.merchantId;
  // Refund before capture: keep it and retry once the capture lands (never lost).
  if (payment.status === 'pending' || payment.status === 'created')
    return { status: 'deferred', note: 'refund_before_capture', merchantId };
  const refund = await refundRepo.findById(String(data.reference), session);
  if (await isRepeat(refund, payment, data, session))
    return { status: 'ignored', note: ALREADY, merchantId };
  if (!refund || String(refund.paymentId) !== String(payment._id))
    return flagRefund('refund_unknown', { payment, refund: null, data }, session);
  const problem = settledRefundProblem(refund, payment, data);
  if (problem) return flagRefund(problem, { payment, refund, data }, session);
  return settleRefund(refund, payment, data, session);
}

/**
 * Our own waiting request, answered by the gateway: settle it at the gateway's figures, and answer any review about that very id.
 * @param {{ _id: unknown, amount: number }} refund @param {PaymentDoc} payment @param {HookData} data @param {Session} session @returns {Promise<Outcome>}
 */
async function settleRefund(refund, payment, data, session) {
  const merchantId = payment.merchantId;
  const seen = { amount: data.amount, currency: data.currency };
  const result = await settlement.applyRefundProcessed(
    payment,
    {
      refundId: String(refund._id),
      amount: refund.amount,
      gatewayRefundId: String(data.refundId),
    },
    session,
    seen,
  );
  if (result === 'held') return { status: 'ignored', note: 'anomaly:refund_mismatch', merchantId };
  if (result === 'applied')
    await settlement.answerReviewsFor(payment, String(data.refundId), session);
  return {
    status: result === 'applied' ? 'processed' : 'ignored',
    note: result === 'applied' ? undefined : ALREADY,
    merchantId,
  };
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
