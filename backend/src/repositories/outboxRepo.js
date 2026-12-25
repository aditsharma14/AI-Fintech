// Persistence for outbox rows; written inside the caller's transaction.
import { randomToken } from '../lib/crypto.js';
import { currentTraceId } from '../lib/trace.js';
import { OutboxEvent } from '../models/outboxEvent.js';

/**
 * @param {{ merchantId: string, type: string, aggregateId: string, payload: unknown }} event
 * @param {import('mongoose').ClientSession} [session]
 */
export const add = (event, session) =>
  OutboxEvent.create([{ traceId: currentTraceId(), ...event }], { session, ordered: true });

/** @param {string} merchantId @param {string} aggregateId */
export const listForAggregate = (merchantId, aggregateId) =>
  OutboxEvent.find({ merchantId, aggregateId }).sort({ _id: 1 }).lean();

/**
 * Takes the next due event and pushes its nextAttemptAt out by a lease, so two dispatchers never send the same one.
 * @param {Date} now @param {Date} leaseUntil
 */
export const claimNext = (now, leaseUntil) =>
  OutboxEvent.findOneAndUpdate(
    { status: 'pending', nextAttemptAt: { $lte: now } },
    { $set: { nextAttemptAt: leaseUntil, claimToken: randomToken(16) } },
    { sort: { nextAttemptAt: 1, _id: 1 }, new: true },
  );

/**
 * Records the outcome of a claimed event only if this worker still holds the claim and the event is still pending.
 * @param {{ _id: unknown, claimToken?: string | null }} event @param {Record<string, unknown>} set @param {Record<string, unknown>} [inc]
 * @returns {Promise<boolean>} false when another worker took the event over (nothing was written)
 */
export async function finishClaimed(event, set, inc = {}) {
  const res = await OutboxEvent.updateOne(
    { _id: event._id, status: 'pending', claimToken: event.claimToken ?? null },
    { $set: set, $inc: inc },
  );
  return res.modifiedCount === 1;
}

/** @param {string} id @param {Record<string, unknown>} set @param {Record<string, unknown>} [inc] */
export const update = (id, set, inc = {}) =>
  OutboxEvent.updateOne({ _id: id }, { $set: set, $inc: inc });

/** @param {string} merchantId @param {string | undefined} status @param {number} limit @param {string | undefined} before */
export function list(merchantId, status, limit, before) {
  /** @type {Record<string, unknown>} */
  const filter = { merchantId };
  if (status) filter.status = status;
  if (before) filter._id = { $lt: before };
  return OutboxEvent.find(filter).sort({ _id: -1 }).limit(limit).lean();
}

/** @param {string} merchantId @param {string} id */
export const findOne = (merchantId, id) =>
  /^[0-9a-f]{24}$/.test(id) ? OutboxEvent.findOne({ _id: id, merchantId }) : Promise.resolve(null);
