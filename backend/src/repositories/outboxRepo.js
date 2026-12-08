// Persistence for outbox rows; written inside the caller's transaction.
import { OutboxEvent } from '../models/outboxEvent.js';

/** @param {{ merchantId: string, type: string, aggregateId: string, payload: unknown }} event @param {import('mongoose').ClientSession} [session] */
export const add = (event, session) => OutboxEvent.create([event], { session, ordered: true });

/** @param {string} merchantId @param {string} aggregateId */
export const listForAggregate = (merchantId, aggregateId) =>
  OutboxEvent.find({ merchantId, aggregateId }).sort({ _id: 1 }).lean();
