// Microbenchmark of the posting transaction on an in-memory replica set: snapshots on/off, one hot merchant vs many (S1 evidence).
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { writeFile, mkdir } from 'node:fs/promises';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { runTransaction } from '../src/db/transaction.js';
import * as ledger from '../src/services/ledgerService.js';
import { setSnapshotsEnabled } from '../src/repositories/ledgerRepo.js';
import { counterSnapshot } from '../src/lib/metrics.js';

const N = Number(process.env.BENCH_POSTINGS ?? 1000);
const CONC = Number(process.env.BENCH_CONCURRENCY ?? 16);
const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await connectDb(rs.getUri(), 'bench_contention', { applyValidator: true });

const lines = (/** @type {number} */ a) => [
  { account: 'gateway_receivable', side: 'debit', amount: a },
  { account: 'customer_clearing', side: 'credit', amount: a },
];

/** @param {boolean} snapshots @param {number} merchants */
async function run(snapshots, merchants) {
  setSnapshotsEnabled(snapshots);
  const ids = Array.from({ length: merchants }, () => String(new mongoose.Types.ObjectId()));
  const name = `bench_${snapshots}_${merchants}`;
  let next = 0;
  /** @type {number[]} */
  const lat = [];
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: CONC }, async () => {
      while (next < N) {
        const i = next++;
        const t = performance.now();
        await runTransaction(name, (session) =>
          ledger.post(ids[i % merchants], lines(100 + (i % 7)), { reference: `r${i}`, session }),
        );
        lat.push(performance.now() - t);
      }
    }),
  );
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  return {
    snapshots,
    merchants,
    postings: N,
    concurrency: CONC,
    postingsPerSec: Math.round(N / secs),
    p50Ms: Math.round(lat[Math.floor(lat.length * 0.5)]),
    p99Ms: Math.round(lat[Math.floor(lat.length * 0.99)]),
    txnRetries: counterSnapshot('aegis_txn_retries_total', { name }),
    retriesPerPosting: +(counterSnapshot('aegis_txn_retries_total', { name }) / N).toFixed(2),
  };
}

const label = process.env.BENCH_LABEL ?? 'local';
const results = [];
for (const [snap, m] of /** @type {Array<[boolean, number]>} */ ([
  [false, 1],
  [true, 1],
  [true, 50],
]))
  results.push(await run(snap, m));
console.table(results);
await mkdir('../bench/results', { recursive: true });
const file = `../bench/results/contention-${process.env.BENCH_TAG ?? 'run'}-${label}.json`;
await writeFile(
  file,
  JSON.stringify({ at: new Date().toISOString(), node: process.version, results }, null, 2),
);
await disconnectDb();
await rs.stop();
