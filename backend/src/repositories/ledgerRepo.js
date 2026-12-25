// Persistence for accounts and journal entries; every query is scoped by merchantId (rule 7).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { Account } from '../models/account.js';
import { BalanceSnapshot } from '../models/balanceSnapshot.js';
import { BalanceDelta } from '../models/balanceDelta.js';
import { JournalEntry } from '../models/journalEntry.js';

/** @typedef {import('mongoose').ClientSession | undefined} Session */

/** @param {Array<Record<string, unknown>>} accounts @param {Session} session */
export const createAccounts = (accounts, session) =>
  Account.create(accounts, { session, ordered: true });

/**
 * Adds any chart account a merchant created before it existed (idempotent).
 * @param {Array<{ merchantId: string, code: string } & Record<string, unknown>>} accounts
 * @param {Session} session
 */
export const ensureAccounts = (accounts, session) =>
  Promise.all(
    accounts.map((a) =>
      Account.updateOne(
        { merchantId: a.merchantId, code: a.code },
        { $setOnInsert: a },
        { upsert: true, session },
      ),
    ),
  );

/** @param {string} merchantId */
export const listAccounts = (merchantId) => Account.find({ merchantId }).lean();

let snapshotsEnabled = true;
/** Process-wide switch set once at startup from config (D34); never toggled at runtime. @param {boolean} on */
export const setSnapshotsEnabled = (on) => {
  snapshotsEnabled = on;
};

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
  if (!snapshotsEnabled) return entry;
  // Append-only: one insert per entry, no document shared with other postings, so concurrent postings for one
  // merchant never conflict (the snapshot upserts did, D34). The checkpoint folds deltas into snapshots later.
  await BalanceDelta.create(
    [
      {
        merchantId: /** @type {import('mongoose').Types.ObjectId} */ (doc.merchantId),
        entryId: entry._id,
        lines: [...deltas].map(([account, d]) => ({ account, debit: d.debit, credit: d.credit })),
      },
    ],
    { session },
  );
  return entry;
}

/**
 * Writes the entry and its snapshot deltas atomically; opens its own transaction unless the caller has one.
 * @param {Record<string, unknown>} doc
 * @param {Session} session
 */
export async function createEntry(doc, session) {
  if (session) return createInSession(doc, session);
  const own = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof createInSession>> | undefined} */
    let entry;
    await withCountedTransaction(own, 'ledger_post', async () => {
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

/**
 * Per account and side: checkpointed snapshot + not-yet-folded deltas, read in one snapshot-isolated transaction so a
 * concurrent fold can neither hide nor double-count a delta. O(accounts + unfolded), not O(entries).
 * @param {string} merchantId
 */
export async function sumsByAccount(merchantId) {
  const session = await mongoose.startSession();
  try {
    /** @type {Map<string, number>} */
    const totals = new Map();
    const add = (
      /** @type {string} */ account,
      /** @type {'debit'|'credit'} */ side,
      /** @type {number} */ v,
    ) => totals.set(`${account}|${side}`, (totals.get(`${account}|${side}`) ?? 0) + v);
    await withCountedTransaction(
      session,
      'balance_read',
      async () => {
        totals.clear();
        for (const d of await BalanceSnapshot.find({ merchantId }).session(session).lean()) {
          add(d.account, 'debit', d.debit);
          add(d.account, 'credit', d.credit);
        }
        for (const delta of await BalanceDelta.find({ merchantId, folded: false })
          .session(session)
          .lean())
          for (const l of delta.lines) {
            add(l.account, 'debit', l.debit);
            add(l.account, 'credit', l.credit);
          }
      },
      { readConcern: { level: 'snapshot' } },
    );
    return [...totals].map(([k, total]) => {
      const [account, side] = k.split('|');
      return { _id: { account, side }, total };
    });
  } finally {
    await session.endSession();
  }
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
