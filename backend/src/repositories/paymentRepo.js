// Persistence for payments; the only code that writes `status` is conditionalUpdate (called by the state machine).
import { isDuplicateKey } from '../lib/mongoErrors.js';
import mongoose from 'mongoose';
import { Payment } from '../models/payment.js';
import { currentTraceId } from '../lib/trace.js';
import { conflict } from '../lib/errors.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Record<string, unknown>} doc @param {Session} [session] */
export async function create(doc, session) {
  try {
    const [payment] = await Payment.create([{ traceId: currentTraceId(), ...doc }], {
      session,
      ordered: true,
    });
    return payment;
  } catch (err) {
    // The partial unique index on orderId: another attempt for this order is already active.
    if (isDuplicateKey(err))
      throw conflict('Order already has an active payment', 'ORDER_HAS_ACTIVE_PAYMENT');
    throw err;
  }
}

/** @param {string} merchantId @param {string} id @param {Session} [session] */
export function findById(merchantId, id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return Payment.findOne({ _id: id, merchantId }).session(session ?? null);
}

/**
 * Compare-and-set on (status, version): matches only if nobody changed the payment since it was read.
 * @param
 *   {{ merchantId: string, id: string, fromStatus: string, version: number, set: Record<string, unknown>,
 *     history: Record<string, unknown> }}
 *   u
 * @param {Session} session
 */
export const conditionalUpdate = (u, session) =>
  Payment.findOneAndUpdate(
    { _id: u.id, merchantId: u.merchantId, status: u.fromStatus, version: u.version },
    { $set: u.set, $inc: { version: 1 }, $push: { history: u.history } },
    { new: true, session },
  );

/**
 * @param {string} merchantId
 * @param {{ status?: string, gateway?: string, orderId?: string, from?: Date, to?: Date }} f
 * @param {number} limit @param {string | undefined} before
 */
export function list(merchantId, f, limit, before) {
  /** @type {Record<string, unknown>} */
  const filter = { merchantId };
  if (f.status) filter.status = f.status;
  if (f.gateway) filter.gateway = f.gateway;
  if (f.orderId) filter.orderId = f.orderId;
  if (f.from || f.to)
    filter.createdAt = { ...(f.from && { $gte: f.from }), ...(f.to && { $lte: f.to }) };
  if (before) filter._id = { $lt: before };
  return Payment.find(filter).sort({ _id: -1 }).limit(limit).lean();
}

/** Non-tenant lookups are only for gateway callbacks, where the payment itself identifies the merchant. */
/** @param {string} gateway @param {string} gatewayPaymentId @param {Session} [session] */
export const findByGatewayId = (gateway, gatewayPaymentId, session) =>
  Payment.findOne({
    gateway: /** @type {import('../lib/gateways.js').Gateway} */ (gateway), // validated against GATEWAYS by the caller
    gatewayPaymentId,
  }).session(session ?? null);

/**
 * Atomically reserves refund capacity: succeeds only if refunded + pending + amount stays within the captured amount.
 * The check lives in the filter, so concurrent requests cannot both pass it (rule 6).
 * @param {string} merchantId @param {string} id @param {number} amount @param {Session} session
 */
export const reserveRefundCapacity = (merchantId, id, amount, session) =>
  Payment.findOneAndUpdate(
    {
      _id: id,
      merchantId,
      status: { $in: ['captured', 'partially_refunded'] },
      $expr: {
        $lte: [
          {
            $add: [
              '$refundedAmount',
              '$refundPending',
              { $ifNull: ['$disputedAmount', 0] },
              amount,
            ],
          },
          '$amount',
        ],
      },
    },
    { $inc: { refundPending: amount } },
    { new: true, session },
  );

/** @param {string} merchantId @param {string} id @param {number} amount @param {Session} session */
export const releaseRefundCapacity = (merchantId, id, amount, session) =>
  Payment.findOneAndUpdate(
    { _id: id, merchantId },
    { $inc: { refundPending: -amount } },
    { new: true, session },
  );

/** Payments still waiting on a gateway outcome, oldest first (poller input). */
/** @param {Date} olderThan @param {number} limit */
export const listPendingOlderThan = (olderThan, limit) =>
  Payment.find({
    status: 'pending',
    captureHold: { $exists: false },
    updatedAt: { $lte: olderThan },
  })
    .sort({ updatedAt: 1 })
    .limit(limit);

/** Internal (worker) lookup by id only; callers must be background jobs, never request handlers. */
/** @param {string} id @param {Session} [session] */
export const findByIdAnyMerchant = (id, session) => Payment.findById(id).session(session ?? null);

/** Stores the AI risk assessment. It is informational only and deliberately not a status change. */
/**
 * @param {string} merchantId
 * @param {string} id
 * @param {{ riskScore: number | null, decision: string, topReasons: string[], modelVersion?: string }} risk
 */
export const setRisk = (merchantId, id, risk) =>
  Payment.updateOne(
    // riskPending in the filter makes scoring apply once even if two workers pick the same payment.
    { _id: id, merchantId, riskPending: true },
    {
      $set: {
        riskPending: false,
        riskScore: risk.riskScore ?? undefined,
        riskDecision: risk.decision,
        riskReasons: risk.topReasons,
        riskModelVersion: risk.modelVersion,
      },
    },
  );

/** Payments whose gateway call never confirmed (timeout or crash): the sweeper resolves them by reference. */
/** @param {Date} olderThan @param {number} limit */
export const listCreatedOlderThan = (olderThan, limit) =>
  Payment.find({ status: 'created', updatedAt: { $lte: olderThan } })
    .sort({ updatedAt: 1 })
    .limit(limit);

/** Payments still waiting for a score, oldest first; optionally scoped to one merchant (tests, backfills). */
/** @param {number} limit @param {string} [merchantId] */
export const listUnscored = (limit, merchantId) =>
  Payment.find({ riskPending: true, ...(merchantId ? { merchantId } : {}) })
    .sort({ createdAt: 1 })
    .limit(limit);

/** Velocity input: the merchant's payments in the hour up to and including `at`. */
/** @param {string} merchantId @param {Date} at */
export const countHourEnding = (merchantId, at) =>
  Payment.countDocuments({
    merchantId,
    createdAt: { $gt: new Date(at.getTime() - 3600_000), $lte: at },
  });

/** Payments by this merchant in the hour up to and including `at` that share a risk hash (field = 'ipHash' | 'tokenHash'). */
/** @param {string} merchantId @param {'ipHash' | 'tokenHash'} field @param {string} hash @param {Date} at */
export const countHourByHash = (merchantId, field, hash, at) =>
  Payment.countDocuments({
    merchantId,
    [`riskContext.${field}`]: hash,
    createdAt: { $gt: new Date(at.getTime() - 3600_000), $lte: at },
  });

/** True when this merchant has no earlier payment from the device (by hash). */
/** @param {string} merchantId @param {string} deviceHash @param {Date} at @param {unknown} excludeId */
export const isNewDevice = async (merchantId, deviceHash, at, excludeId) =>
  !(await Payment.exists({
    merchantId,
    'riskContext.deviceHash': deviceHash,
    _id: { $lt: excludeId },
  }));

/** Amounts of the merchant's most recent payments created before the given payment id (newest first, capped). */
/** @param {string} merchantId @param {unknown} beforeId @param {number} limit */
export const recentAmounts = async (merchantId, beforeId, limit) =>
  (
    await Payment.find({ merchantId, _id: { $lt: beforeId } })
      .sort({ _id: -1 })
      .limit(limit)
      .select({ amount: 1 })
      .lean()
  ).map((p) => p.amount);

/**
 * A change stream of status changes (and inserts) for one merchant's payments, so every process that writes payments is seen.
 * Each change carries Mongo's resume token as `_id`, which the SSE route hands out as the event id.
 * A change stream only exists on the server once its first aggregate has run, which is asynchronous, so a write made right
 * after the caller announced "ready" could be missed. Pass `startAtOperationTime` (from `currentOperationTime`, taken
 * before announcing) to make the start point exact; it cannot be combined with `resumeAfter`.
 * @param {string} merchantId @param {unknown} [resumeAfter] @param {import('mongodb').Timestamp} [startAtOperationTime]
 */
export function watchStatusChanges(merchantId, resumeAfter, startAtOperationTime) {
  return Payment.watch(
    [
      {
        $match: {
          operationType: { $in: ['insert', 'update', 'replace'] },
          'fullDocument.merchantId': new mongoose.Types.ObjectId(merchantId),
        },
      },
    ],
    {
      fullDocument: 'updateLookup',
      ...(resumeAfter ? { resumeAfter } : startAtOperationTime ? { startAtOperationTime } : {}),
    },
  );
}

/** The server's current operation time: every write acknowledged after this call is at or after it. */
export async function currentOperationTime() {
  const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
  /** @type {import('mongodb').Timestamp | undefined} */
  const t = hello?.operationTime ?? hello?.$clusterTime?.clusterTime;
  return t;
}
