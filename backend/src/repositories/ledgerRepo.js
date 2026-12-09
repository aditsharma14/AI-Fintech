// Persistence for accounts and journal entries; every query is scoped by merchantId (rule 7).
import mongoose from 'mongoose';
import { Account } from '../models/account.js';
import { BalanceSnapshot } from '../models/balanceSnapshot.js';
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

/** @param {Record<string, unknown>} doc @param {import('mongoose').ClientSession} session */
async function createInSession(doc, session) {
  const [entry] = await JournalEntry.create([doc], { session });
  /** @type {Map<string, { debit: number, credit: number }>} */
  const deltas = new Map();
  for (const l of /** @type {Array<{ account: string, side: 'debit' | 'credit', amount: number }>} */ (
    doc.lines
  )) {
    const d = deltas.get(l.account) ?? { debit: 0, credit: 0 };
    d[l.side] += l.amount;
    deltas.set(l.account, d);
  }
  // Same transaction as the entry: the snapshot can never disagree with the journal because of a partial failure.
  await BalanceSnapshot.bulkWrite(
    [...deltas].map(([account, d]) => ({
      updateOne: {
        filter: {
          merchantId: /** @type {import('mongoose').Types.ObjectId} */ (doc.merchantId),
          account,
        },
        update: { $inc: { debit: d.debit, credit: d.credit } },
        upsert: true,
      },
    })),
    { session, ordered: true },
  );
  return entry;
}

/** Writes the entry and its snapshot deltas atomically; opens its own transaction unless the caller has one. @param {Record<string, unknown>} doc @param {Session} session */
export async function createEntry(doc, session) {
  if (session) return createInSession(doc, session);
  const own = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof createInSession>> | undefined} */
    let entry;
    await own.withTransaction(async () => {
      entry = await createInSession(doc, own);
    });
    if (!entry) throw new Error('journal entry was not created');
    return entry;
  } finally {
    await own.endSession();
  }
}

/** @param {string} merchantId @param {string} idempotencyKey @param {Session} [session] */
export const findByKey = (merchantId, idempotencyKey, session) =>
  JournalEntry.findOne({ merchantId, idempotencyKey }).session(session ?? null);

/** @param {string} merchantId @param {string} id @param {Session} [session] */
export function findEntry(merchantId, id, session) {
  if (!mongoose.isValidObjectId(id)) return Promise.resolve(null);
  return JournalEntry.findOne({ _id: id, merchantId }).session(session ?? null);
}

/** Sums per account and side from the running snapshots (O(accounts), not O(entries)). */
export async function sumsByAccount(/** @type {string} */ merchantId) {
  const docs = await BalanceSnapshot.find({ merchantId }).lean();
  return docs.flatMap((d) => [
    { _id: { account: d.account, side: 'debit' }, total: d.debit },
    { _id: { account: d.account, side: 'credit' }, total: d.credit },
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
