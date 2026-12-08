// Persistence for idempotency records; the unique (merchantId, key) index arbitrates concurrent requests.
import { IdempotencyKey } from '../models/idempotencyKey.js';

/** @param {string} merchantId @param {string} key @param {string} requestHash */
export const begin = (merchantId, key, requestHash) =>
  IdempotencyKey.create({ merchantId, key, requestHash, state: 'in_progress' });

/** @param {string} merchantId @param {string} key */
export const find = (merchantId, key) => IdempotencyKey.findOne({ merchantId, key }).lean();

/** @param {string} merchantId @param {string} key @param {number} status @param {unknown} body */
export const complete = (merchantId, key, status, body) =>
  IdempotencyKey.updateOne(
    { merchantId, key },
    { $set: { state: 'completed', responseStatus: status, responseBody: body } },
  );

/** @param {string} merchantId @param {string} key */
export const release = (merchantId, key) => IdempotencyKey.deleteOne({ merchantId, key });
