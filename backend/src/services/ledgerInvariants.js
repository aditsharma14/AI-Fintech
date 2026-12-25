// Recomputes ledger truth from the journal and reports violations; the nightly check wraps this.
import { BalanceSnapshot } from '../models/balanceSnapshot.js';
import { BalanceDelta } from '../models/balanceDelta.js';
import { JournalEntry } from '../models/journalEntry.js';

/** @param {Map<string, number>} m @param {string} k @param {number} n */
function add(m, k, n) {
  m.set(k, (m.get(k) ?? 0) + n);
}

/**
 * @typedef {{ _id: unknown, merchantId: unknown, reversalOf?: unknown, lines?: Array<{ amount: number, side: string, account: unknown }> }}
 * RawEntry
 */

/**
 * Checks one entry and adds its lines to the journal truth.
 * @param {RawEntry} e
 * @param {Set<string>} ids
 * @param {Map<string, number>} truth
 * @param {string[]} problems
 * @returns {number} the entry's debit minus credit
 */
function checkEntry(e, ids, truth, problems) {
  let debit = 0;
  let credit = 0;
  for (const l of e.lines ?? []) {
    if (!Number.isSafeInteger(l.amount) || l.amount <= 0)
      problems.push(`entry ${e._id}: bad amount ${l.amount}`);
    if (l.side === 'debit') debit += l.amount;
    else credit += l.amount;
    add(truth, `${e.merchantId}|${l.account}|${l.side}`, l.amount);
  }
  if (debit !== credit) problems.push(`entry ${e._id}: debits ${debit} != credits ${credit}`);
  if (e.reversalOf && !ids.has(String(e.reversalOf))) {
    problems.push(`entry ${e._id}: reverses missing entry ${e.reversalOf}`);
  }
  return debit - credit;
}

/**
 * Snapshots are a cache of the journal; not-yet-folded deltas are part of the balance,
 * so the expected cache is snapshot + unfolded deltas.
 * @returns {Promise<Map<string, number>>}
 */
async function cachedBalances() {
  const snaps = new Map();
  for (const d of await BalanceSnapshot.collection.find({}).toArray()) {
    snaps.set(`${d.merchantId}|${d.account}|debit`, d.debit);
    snaps.set(`${d.merchantId}|${d.account}|credit`, d.credit);
  }
  for (const d of await BalanceDelta.collection.find({ folded: false }).toArray())
    for (const l of d.lines) {
      add(snaps, `${d.merchantId}|${l.account}|debit`, l.debit);
      add(snaps, `${d.merchantId}|${l.account}|credit`, l.credit);
    }
  return snaps;
}

/**
 * Reads raw documents (bypassing Mongoose validators) so entries written around the app are caught too.
 * @returns {Promise<string[]>} human-readable problems; empty means healthy
 */
export async function checkInvariants() {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, number>} */
  const merchantNet = new Map();
  /** @type {Map<string, number>} journal truth per merchant|account|side */
  const truth = new Map();
  const entries = await JournalEntry.collection.find({}).toArray();
  const ids = new Set(entries.map((e) => String(e._id)));
  for (const e of entries)
    add(
      merchantNet,
      String(e.merchantId),
      checkEntry(/** @type {RawEntry} */ (/** @type {unknown} */ (e)), ids, truth, problems),
    );
  for (const [merchantId, net] of merchantNet) {
    if (net !== 0) problems.push(`merchant ${merchantId}: trial balance off by ${net}`);
  }
  // Any difference means a write bypassed the posting path or a snapshot drifted.
  const snaps = await cachedBalances();
  for (const k of new Set([...truth.keys(), ...snaps.keys()])) {
    const expected = truth.get(k) ?? 0;
    const actual = snaps.get(k) ?? 0;
    if (expected !== actual) {
      const [merchantId, account, side] = k.split('|');
      problems.push(
        `merchant ${merchantId}: snapshot ${account} ${side} is ${actual}, journal says ${expected}`,
      );
    }
  }
  return problems;
}
