// Balance snapshots: written in the posting transaction, read by getBalances, and checked against the journal.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import * as ledger from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { BalanceSnapshot } from '../src/models/balanceSnapshot.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { rebuildSnapshots } from '../src/db/balanceSnapshots.js';
import { foldDeltas } from '../src/services/balanceCheckpoint.js';
import { BalanceDelta } from '../src/models/balanceDelta.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const newMerchant = async () => (await registerMerchant(app)).merchantId;
const capture = (/** @type {number} */ amount) => [
  { account: 'gateway_receivable', side: 'debit', amount },
  { account: 'customer_clearing', side: 'credit', amount },
];
const db = () =>
  /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db));

/** Ground truth: balances recomputed from the journal by a full scan. */
async function fullScan(/** @type {string} */ merchantId) {
  const rows = await JournalEntry.aggregate([
    { $match: { merchantId: new mongoose.Types.ObjectId(merchantId) } },
    { $unwind: '$lines' },
    { $group: { _id: { a: '$lines.account', s: '$lines.side' }, t: { $sum: '$lines.amount' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [`${r._id.a}:${r._id.s}`, r.t]));
}
async function snapshotMap(/** @type {string} */ merchantId) {
  const docs = await BalanceSnapshot.find({ merchantId }).lean();
  return Object.fromEntries(
    docs
      .flatMap((d) => [
        [`${d.account}:debit`, d.debit],
        [`${d.account}:credit`, d.credit],
      ])
      .filter(([, v]) => Number(v) > 0),
  );
}

describe('snapshots', () => {
  it('equal a full recomputation after postings and a reversal', async () => {
    const m = await newMerchant();
    const e = await ledger.post(m, capture(10000), { reference: 'a' });
    await ledger.post(m, capture(2500), { reference: 'b' });
    await ledger.reverse(m, String(e._id), 'test');
    await foldDeltas();
    expect(await snapshotMap(m)).toEqual(await fullScan(m));
  });

  it('getBalances reads the snapshot (not a scan): a tampered snapshot shows up in the answer', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(10000), { reference: 'a' });
    await foldDeltas();
    await BalanceSnapshot.updateOne(
      { merchantId: m, account: 'gateway_receivable' },
      { $inc: { debit: 7 } },
    );
    const row = (await ledger.getBalances(m)).accounts.find(
      (a) => a.account === 'gateway_receivable',
    );
    expect(row?.debit).toBe(10007);
    await BalanceSnapshot.updateOne(
      { merchantId: m, account: 'gateway_receivable' },
      { $inc: { debit: -7 } },
    ); // undo, other tests assert a clean checker
  });

  it('are written in the posting transaction: an aborted transaction leaves neither entry nor snapshot change', async () => {
    const m = await newMerchant();
    const session = await mongoose.startSession();
    await expect(
      session.withTransaction(async () => {
        await ledger.post(m, capture(999), { reference: 'x', session });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    await session.endSession();
    expect(await JournalEntry.countDocuments({ merchantId: m })).toBe(0);
    expect(await BalanceDelta.countDocuments({ merchantId: m })).toBe(0);
    expect(await snapshotMap(m)).toEqual({});
  });

  it('lose no updates under 30 concurrent postings', async () => {
    const m = await newMerchant();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => ledger.post(m, capture(100), { reference: `c${i}` })),
    );
    await foldDeltas();
    expect(await snapshotMap(m)).toEqual({
      'gateway_receivable:debit': 3000,
      'customer_clearing:credit': 3000,
    });
    expect(await snapshotMap(m)).toEqual(await fullScan(m));
  });
});

describe('append-only deltas and the checkpoint (S1)', () => {
  const balanceOf = async (/** @type {string} */ m, /** @type {string} */ acct) =>
    (await ledger.getBalances(m)).accounts.find((a) => a.account === acct)?.debit;

  it('a posting writes a delta and does not touch the snapshot; balances are right before and after the fold', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(700), { reference: 'a' });
    await ledger.post(m, capture(300), { reference: 'b' });
    expect(await BalanceSnapshot.countDocuments({ merchantId: m })).toBe(0);
    expect(await BalanceDelta.countDocuments({ merchantId: m, folded: false })).toBe(2);
    expect(await balanceOf(m, 'gateway_receivable')).toBe(1000);
    await foldDeltas();
    expect(await BalanceDelta.countDocuments({ merchantId: m, folded: false })).toBe(0);
    expect(await snapshotMap(m)).toEqual(await fullScan(m));
    expect(await balanceOf(m, 'gateway_receivable')).toBe(1000);
  });

  it('three checkpoint workers folding at once apply every delta exactly once', async () => {
    const m = await newMerchant();
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => ledger.post(m, capture(100), { reference: `f${i}` })),
    );
    await Promise.all([foldDeltas(), foldDeltas(), foldDeltas()]);
    await foldDeltas();
    expect(await snapshotMap(m)).toEqual({
      'gateway_receivable:debit': 4000,
      'customer_clearing:credit': 4000,
    });
    expect(await balanceOf(m, 'gateway_receivable')).toBe(4000);
    expect(await checkInvariants()).toEqual([]);
  });

  it('postings made while a fold runs are never lost or counted twice', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(100), { reference: 'seed' });
    const posting = Promise.all(
      Array.from({ length: 20 }, (_, i) => ledger.post(m, capture(10), { reference: `p${i}` })),
    );
    await Promise.all([foldDeltas(), foldDeltas()]);
    await posting;
    expect(await balanceOf(m, 'gateway_receivable')).toBe(300);
    await foldDeltas();
    expect(await snapshotMap(m)).toEqual(await fullScan(m));
  });
});

describe('drift detection and repair', () => {
  it('the invariant checker flags a snapshot that disagrees with the journal', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(5000), { reference: 'a' });
    expect(await checkInvariants()).toEqual([]); // unfolded deltas count
    await foldDeltas();
    expect(await checkInvariants()).toEqual([]);
    await BalanceSnapshot.updateOne(
      { merchantId: m, account: 'customer_clearing' },
      { $inc: { credit: -1 } },
    );
    const problems = await checkInvariants();
    expect(problems.some((p) => p.includes('snapshot') && p.includes(m))).toBe(true);
    await rebuildSnapshots(db());
    expect(await checkInvariants()).toEqual([]);
  });

  it('flags a journal entry written around the app (no snapshot update), and rebuild backfills deleted snapshots', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(300), { reference: 'a' });
    await foldDeltas();
    await JournalEntry.collection.insertOne({
      merchantId: new mongoose.Types.ObjectId(m),
      currency: 'INR',
      reference: 'raw',
      lines: [
        { account: 'gateway_receivable', side: 'debit', amount: 50 },
        { account: 'customer_clearing', side: 'credit', amount: 50 },
      ],
    });
    expect((await checkInvariants()).some((p) => p.includes('snapshot'))).toBe(true);
    await BalanceSnapshot.deleteMany({ merchantId: m });
    await rebuildSnapshots(db());
    expect(await snapshotMap(m)).toEqual(await fullScan(m));
    expect(await checkInvariants()).toEqual([]);
  });
});
