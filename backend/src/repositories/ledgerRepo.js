// Persistence for accounts and journal entries; every query is scoped by merchantId (rule 7).
import mongoose from 'mongoose';
import { Account } from '../models/account.js';
import { JournalEntry } from '../models/journalEntry.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Array<Record<string, unknown>>} accounts @param {Session} session */
export const createAccounts = (accounts, session) =>
  Account.create(accounts, { session, ordered: true });

/** @param {string} merchantId @param {string[]} codes */
export const countAccounts = (merchantId, codes) =>
  Account.countDocuments({ merchantId, code: { $in: codes } });

/** @param {string} merchantId */
export const listAccounts = (merchantId) => Account.find({ merchantId }).lean();

/** @param {Record<string, unknown>} doc @param {Session} session */
export async function createEntry(doc, session) {
  const [entry] = await JournalEntry.create([doc], { session });
  return entry;
}

/** @param {string} merchantId @param {string} idempotencyKey @param {Session} [session] */
export const findByKey = (merchantId, idempotencyKey, session) =>
  JournalEntry.findOne({ merchantId, idempotencyKey }).session(session ?? null);

/** @param {string} merchantId @param {string} id @param {Session} [session] */
export function findEntry(merchantId, id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return JournalEntry.findOne({ _id: id, merchantId }).session(session ?? null);
}

/** Sums of line amounts per account and side, computed from the journal itself. */
export function sumsByAccount(/** @type {string} */ merchantId) {
  return JournalEntry.aggregate([
    { $match: { merchantId: new mongoose.Types.ObjectId(merchantId) } },
    { $unwind: '$lines' },
    {
      $group: {
        _id: { account: '$lines.account', side: '$lines.side' },
        total: { $sum: '$lines.amount' },
      },
    },
  ]);
}

/**
 * Newest-first page; `before` is the _id of the last entry of the previous page (cursor pagination).
 * @param {string} merchantId @param {number} limit @param {string | undefined} before
 */
export function listEntries(merchantId, limit, before) {
  /** @type {Record<string, unknown>} */
  const filter = { merchantId };
  if (before && mongoose.isValidObjectId(before)) filter._id = { $lt: before };
  return JournalEntry.find(filter).sort({ _id: -1 }).limit(limit).lean();
}

/** @param {string} merchantId @param {string} paymentRef */
export const listByReference = (merchantId, paymentRef) =>
  JournalEntry.find({ merchantId, reference: paymentRef }).sort({ _id: 1 }).lean();
