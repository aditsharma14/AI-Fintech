// Checkpoint: folds append-only balance deltas into the per-account snapshots, off the hot posting path (D34).
import { BalanceDelta } from '../models/balanceDelta.js';
import { BalanceSnapshot } from '../models/balanceSnapshot.js';
import { runTransaction } from '../db/transaction.js';

const BATCH = 500;

/** Folds up to BATCH unfolded deltas of one merchant; returns how many this call applied. @param {string} merchantId */
async function foldMerchant(merchantId) {
  return runTransaction('balance_fold', async (session) => {
    const deltas = await BalanceDelta.find({ merchantId, folded: false })
      .sort({ _id: 1 })
      .limit(BATCH)
      .session(session)
      .lean();
    if (deltas.length === 0) return 0;
    // Claim first: if another checkpoint folded any of these already, abort and retry against fresh data.
    const claimed = await BalanceDelta.updateMany(
      { _id: { $in: deltas.map((d) => d._id) }, folded: false },
      { $set: { folded: true, foldedAt: new Date() } },
      { session },
    );
    if (claimed.modifiedCount !== deltas.length) throw transientRetry();
    /** @type {Map<string, { debit: number, credit: number }>} */
    const sums = new Map();
    for (const d of deltas)
      for (const l of d.lines) {
        const s = sums.get(l.account) ?? { debit: 0, credit: 0 };
        s.debit += l.debit;
        s.credit += l.credit;
        sums.set(l.account, s);
      }
    await BalanceSnapshot.bulkWrite(
      [...sums].map(([account, s]) => ({
        updateOne: {
          filter: { merchantId, account },
          update: { $inc: { debit: s.debit, credit: s.credit } },
          upsert: true,
        },
      })),
      { session },
    );
    return deltas.length;
  });
}

/** An error the driver treats as transient, so the whole fold transaction reruns on fresh data. */
function transientRetry() {
  const e = new Error('deltas were folded concurrently');
  /** @type {Error & { hasErrorLabel(l: string): boolean }} */
  const labelled = Object.assign(e, {
    hasErrorLabel: (/** @type {string} */ l) => l === 'TransientTransactionError',
  });
  return labelled;
}

/**
 * One checkpoint pass over every merchant with pending deltas. Safe to run in any number of processes at once.
 * @returns {Promise<{ folded: number }>}
 */
export async function foldDeltas() {
  let folded = 0;
  for (const merchantId of await BalanceDelta.distinct('merchantId', { folded: false }))
    folded += await foldMerchant(String(merchantId));
  return { folded };
}
