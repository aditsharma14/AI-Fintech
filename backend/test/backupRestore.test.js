// Backup and restore drill: dump the database, destroy it, restore it, and prove the ledger still balances and nothing moved (D77).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { transition } from '../src/services/paymentStateMachine.js';
import * as ledger from '../src/services/ledgerService.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { dumpDatabase, restoreDatabase } from '../src/db/backup.js';
import { connectDb } from '../src/db/connect.js';

/** @type {import('express').Express} */
let app;
/** @type {string} */
let dbName;
/** @type {string[]} */
const dirs = [];

/** The live database handle (typed non-null: the drill always runs connected). */
const database = () =>
  /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db));

const snapshot = async (/** @type {string[]} */ ids) =>
  Promise.all(
    ids.map(async (merchantId) => ({
      merchantId,
      balances: Object.fromEntries(
        (await ledger.getBalances(merchantId)).accounts.map((a) => [a.account, a.balance]),
      ),
    })),
  );

/** Empties the database, rebuilds validator and indexes, then books two merchants of activity. Each test starts here, so order never matters. */
async function freshLedger() {
  await mongoose.connection.dropDatabase();
  await connectDb(process.env.TEST_MONGO_URL ?? '', dbName, { applyValidator: true });
  const merchants = [];
  for (let i = 0; i < 2; i++) {
    const m = await registerMerchant(app);
    merchants.push(m.merchantId);
    const paid = await pendingPayment(app, m.token, 10000 * (i + 1));
    await postWebhook(app, 'swiftpay', capturedEvent(paid));
    const late = await pendingPayment(app, m.token, 7700);
    await transition(m.merchantId, late.id, 'expired', { reason: 'test_expired' });
    await postWebhook(app, 'swiftpay', capturedEvent(late)); // books money and reserves an auto refund
    await resolveRefunds({ gatewayClient: fakeGateway(), staleAfterMs: 0 });
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'aegis-backup-'));
  dirs.push(dir);
  return { merchants, dir, before: await snapshot(merchants) };
}

beforeAll(async () => {
  ({ app } = await startTestApp());
  dbName = mongoose.connection.name;
});
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await stopTestApp();
});

describe('backup and restore', () => {
  it('the ledger is balanced before the disaster, then dump, drop, restore leaves every balance, entry and invariant identical', async () => {
    const { merchants, dir, before } = await freshLedger();
    expect(await checkInvariants()).toEqual([]);
    expect(before[0].balances.merchant_balance).toBeGreaterThan(0);

    const counts = await dumpDatabase(database(), dir);
    expect(counts.journalentries).toBeGreaterThan(4);
    const entriesBefore = await database().collection('journalentries').countDocuments();

    await mongoose.connection.dropDatabase(); // the disaster
    expect(await database().collection('journalentries').countDocuments()).toBe(0);

    // A fresh start: validator and indexes exist first, so the restore passes through the same guards as the app.
    await connectDb(process.env.TEST_MONGO_URL ?? '', dbName, { applyValidator: true });
    expect(await restoreDatabase(database(), dir)).toEqual(counts);
    expect(await database().collection('journalentries').countDocuments()).toBe(entriesBefore);
    expect(await snapshot(merchants)).toEqual(before);
    expect(await checkInvariants()).toEqual([]);

    // Restoring again over data is refused, so a second run cannot double every balance.
    await expect(restoreDatabase(database(), dir)).rejects.toThrow(/not empty/i);
  });

  it('a tampered dump is rejected by the journal validator, not silently loaded', async () => {
    const { dir } = await freshLedger();
    await dumpDatabase(database(), dir);
    const file = path.join(dir, 'journalentries.jsonl');
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    const doc = JSON.parse(lines[0]);
    doc.lines[0].amount = { $numberLong: '1' }; // one line changed: debits no longer equal credits
    await writeFile(file, [JSON.stringify(doc), ...lines.slice(1)].join('\n'));
    await mongoose.connection.dropDatabase();
    await connectDb(process.env.TEST_MONGO_URL ?? '', dbName, { applyValidator: true });
    await expect(restoreDatabase(database(), dir)).rejects.toThrow(/validation/i);
    expect(await database().collection('journalentries').countDocuments()).toBe(0);
  });
});
