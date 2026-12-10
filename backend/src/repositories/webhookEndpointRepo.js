// Persistence for merchant webhook endpoints and the delivery attempt log.
import { WebhookEndpoint } from '../models/webhookEndpoint.js';
import { WebhookDelivery } from '../models/webhookDelivery.js';

/** @param {string} merchantId */
export const findEndpoint = (merchantId) => WebhookEndpoint.findOne({ merchantId });

/** @param {string} merchantId @param {import('mongoose').ClientSession} [session] */
export const findEndpointIn = (merchantId, session) =>
  WebhookEndpoint.findOne({ merchantId }).session(session ?? null);

/** @param {string} merchantId @param {Record<string, unknown>} set @param {import('mongoose').ClientSession} [session] */
export const upsertEndpoint = (merchantId, set, session) =>
  WebhookEndpoint.findOneAndUpdate(
    { merchantId },
    { $set: set },
    { upsert: true, returnDocument: 'after', session },
  );

/** @param {Record<string, unknown>} doc */
export const logAttempt = (doc) => WebhookDelivery.create(doc);

/** @param {string} merchantId @param {string} outboxEventId */
export const attemptsFor = (merchantId, outboxEventId) =>
  WebhookDelivery.find({ merchantId, outboxEventId }).sort({ attempt: 1 }).lean();
