// Recomputes ledger truth from the journal and reports violations; the nightly check wraps this.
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
  return problems;
}
