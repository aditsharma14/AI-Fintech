// A webhook arrives: its signature is verified, the event is stored once, and processing is started.
import { isDuplicateKey } from '../../lib/mongoErrors.js';
import { z } from 'zod';
import { badRequest, notFound, unauthorized } from '../../lib/errors.js';
import { GATEWAYS } from '../../lib/gateways.js';
import { incCounter } from '../../lib/metrics.js';
import { logger } from '../../lib/logger.js';
import { verifySignature } from '../../lib/webhookSignature.js';
import { mapRazorpayEvent, verifyRazorpaySignature } from '../../lib/razorpay.js';
import { webhookSecretFor } from '../../config.js';
import * as eventRepo from '../../repositories/webhookEventRepo.js';
import { processEvent } from './process.js';

const envelopeSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({ gatewayPaymentId: z.string().min(1) }).passthrough(),
});

/**
 * Entry point for POST /webhooks/:gateway. Invalid signatures write nothing at all.
 * @param {import('../../config.js').Config} config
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
 * @param {import('../../config.js').Config} config
 * @param {string} rawBody
 * @param {string | undefined} signature
 * @param {string | undefined} eventId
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
