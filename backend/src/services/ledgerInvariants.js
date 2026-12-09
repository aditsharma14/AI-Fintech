// Recomputes ledger truth from the journal and reports violations; the nightly check wraps this.
import { BalanceSnapshot } from '../models/balanceSnapshot.js';
import { BalanceDelta } from '../models/balanceDelta.js';
import { JournalEntry } from '../models/journalEntry.js';

/**
 * Reads raw documents (bypassing Mongoose validators) so entries written around the app are caught too.
 * @returns {Promise<string[]>} human-readable problems; empty means healthy
 */
export async function checkInvariants() {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, number>} */
  const merchantNet = new Map();
  const ids = new Set();
  /** @type {Map<string, number>} journal truth per merchant|account|side */
  const truth = new Map();
  const cursor = JournalEntry.collection.find({});
  const entries = await cursor.toArray();
  for (const e of entries) ids.add(String(e._id));
  for (const e of entries) {
    let debit = 0;
    let credit = 0;
    for (const l of e.lines ?? []) {
      if (!Number.isSafeInteger(l.amount) || l.amount <= 0)
        problems.push(`entry ${e._id}: bad amount ${l.amount}`);
      if (l.side === 'debit') debit += l.amount;
      else credit += l.amount;
      const k = `${e.merchantId}|${l.account}|${l.side}`;
      truth.set(k, (truth.get(k) ?? 0) + l.amount);
    }
    if (debit !== credit) problems.push(`entry ${e._id}: debits ${debit} != credits ${credit}`);
    const key = String(e.merchantId);
    merchantNet.set(key, (merchantNet.get(key) ?? 0) + debit - credit);
    if (e.reversalOf && !ids.has(String(e.reversalOf))) {
      problems.push(`entry ${e._id}: reverses missing entry ${e.reversalOf}`);
    }
  }
  for (const [merchantId, net] of merchantNet) {
    if (net !== 0) problems.push(`merchant ${merchantId}: trial balance off by ${net}`);
  }
  // Snapshots are a cache of the journal: any difference means a write bypassed the posting path or a snapshot drifted.
  const snaps = new Map();
  for (const d of await BalanceSnapshot.collection.find({}).toArray()) {
    snaps.set(`${d.merchantId}|${d.account}|debit`, d.debit);
    snaps.set(`${d.merchantId}|${d.account}|credit`, d.credit);
  }
  // Not-yet-folded deltas are part of the balance, so the check is snapshot + unfolded deltas == journal.
  for (const d of await BalanceDelta.collection.find({ folded: false }).toArray())
    for (const l of d.lines) {
      const kd = `${d.merchantId}|${l.account}|debit`;
      const kc = `${d.merchantId}|${l.account}|credit`;
      snaps.set(kd, (snaps.get(kd) ?? 0) + l.debit);
      snaps.set(kc, (snaps.get(kc) ?? 0) + l.credit);
    }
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
