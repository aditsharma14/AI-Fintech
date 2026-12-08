// Persistence for merchant webhook endpoints and the delivery attempt log.
import { WebhookEndpoint } from '../models/webhookEndpoint.js';
import { WebhookDelivery } from '../models/webhookDelivery.js';

/** @param {string} merchantId */
export const findEndpoint = (merchantId) => WebhookEndpoint.findOne({ merchantId });

/** @param {string} merchantId @param {Record<string, unknown>} set */
export const upsertEndpoint = (merchantId, set) =>
  WebhookEndpoint.findOneAndUpdate({ merchantId }, { $set: set }, { upsert: true, new: true });

/** @param {Record<string, unknown>} doc */
export const logAttempt = (doc) => WebhookDelivery.create(doc);

/** @param {string} merchantId @param {string} outboxEventId */
export const attemptsFor = (merchantId, outboxEventId) =>
  WebhookDelivery.find({ merchantId, outboxEventId }).sort({ attempt: 1 }).lean();
