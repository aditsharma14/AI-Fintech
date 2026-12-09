// Measures balance read via snapshot+deltas vs a full journal scan at 100k journal lines for one merchant (S1 evidence).
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { writeFile, mkdir } from 'node:fs/promises';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { rebuildSnapshots } from '../src/db/balanceSnapshots.js';
import * as ledger from '../src/services/ledgerService.js';

const ENTRIES = Number(process.env.BENCH_ENTRIES ?? 50000); // two lines each
const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await connectDb(rs.getUri(), 'bench_read', { applyValidator: true });
const merchantId = new mongoose.Types.ObjectId();
const accounts = ['gateway_receivable', 'customer_clearing', 'fees_expense', 'gst_on_fees'];
for (let off = 0; off < ENTRIES; off += 5000) {
  await JournalEntry.collection.insertMany(
    Array.from({ length: Math.min(5000, ENTRIES - off) }, (_, i) => {
      const a = 100 + ((off + i) % 50);
      return {
        merchantId,
        currency: 'INR',
        reference: `r${off + i}`,
        lines: [
          { account: accounts[(off + i) % 2 === 0 ? 0 : 2], side: 'debit', amount: a },
          { account: accounts[(off + i) % 2 === 0 ? 1 : 3], side: 'credit', amount: a },
        ],
      };
    }),
  );
}
await rebuildSnapshots(
  /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db)),
);

/** @param {() => Promise<unknown>} fn */
async function time(fn, reps = 20) {
  await fn();
  const t = [];
  for (let i = 0; i < reps; i++) {
    const s = performance.now();
    await fn();
    t.push(performance.now() - s);
  }
  t.sort((a, b) => a - b);
  return { medianMs: +t[Math.floor(reps / 2)].toFixed(2), maxMs: +t[reps - 1].toFixed(2) };
}
const scan = () =>
  JournalEntry.aggregate([
    { $match: { merchantId } },
    { $unwind: '$lines' },
    { $group: { _id: { a: '$lines.account', s: '$lines.side' }, t: { $sum: '$lines.amount' } } },
  ]);
const result = {
  at: new Date().toISOString(),
  node: process.version,
  journalLines: ENTRIES * 2,
  snapshotRead: await time(() => ledger.getBalances(String(merchantId))),
  fullScan: await time(scan),
};
console.log(result);
await mkdir('../bench/results', { recursive: true });
await writeFile(
  `../bench/results/balance-read-${process.env.BENCH_LABEL ?? 'local'}.json`,
  JSON.stringify(result, null, 2),
);
await disconnectDb();
await rs.stop();
