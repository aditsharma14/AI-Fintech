// Persistence for inbound webhook events; the unique (gateway, eventId) index arbitrates duplicates.
import { WebhookEvent } from '../models/webhookEvent.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Record<string, unknown>} doc */
export const insert = (doc) => WebhookEvent.create(doc);

/** @param {string} id */
export const findById = (id) => WebhookEvent.findById(id);

/** @param {string} gateway @param {string} eventId */
export const findByEventId = (gateway, eventId) => WebhookEvent.findOne({ gateway, eventId });

/** Atomically takes an unfinished event for processing; null means it is already finished. */
/** @param {string} id @param {Session} session */
export const claim = (id, session) =>
  WebhookEvent.findOneAndUpdate(
    { _id: id, status: { $in: ['received', 'deferred'] } },
    { $set: { status: 'processing' }, $inc: { attempts: 1 } },
    { new: true, session },
  );

/** @param {string} id @param {Record<string, unknown>} set @param {Session} session */
export const finish = (id, set, session) =>
  WebhookEvent.updateOne({ _id: id }, { $set: set }, { session });

/** @param {Date} now @param {number} limit */
export const listDue = (now, limit) =>
  WebhookEvent.find({ status: 'deferred', nextRetryAt: { $lte: now } })
    .sort({ nextRetryAt: 1 })
    .limit(limit);

/** @param {string} gatewayPaymentId */
export const listDeferredFor = (gatewayPaymentId) =>
  WebhookEvent.find({ status: 'deferred', gatewayPaymentId }).sort({ _id: 1 });
