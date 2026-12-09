// Proves the restricted Mongo role: the app user can insert and read journal entries but never change them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { applyJournalValidator } from '../src/db/journalValidator.js';
import { setupAppUser } from '../src/db/appRole.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { Payment } from '../src/models/payment.js';

const DB = 'aegis_immutability';
/** @type {MongoMemoryReplSet} */
let replSet;
/** @type {MongoClient} */
let admin;
/** @type {MongoClient} */
let app;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } },
  });
  const hostPart = replSet.getUri().replace('mongodb://', '').split('/')[0];
  const query = 'replicaSet=testset&authSource=admin';
  admin = new MongoClient(`mongodb://root:rootpw@${hostPart}/?${query}`);
  await admin.connect();
  await applyJournalValidator(admin.db(DB), JournalEntry.collection.name);
  await setupAppUser(admin.db('admin'), { dbName: DB, user: 'aegisapp', password: 'apppw' });
  app = new MongoClient(`mongodb://aegisapp:apppw@${hostPart}/?${query}`);
  await app.connect();
}, 120000);

afterAll(async () => {
  await app?.close();
  await admin?.close();
  await replSet?.stop();
});

const entry = () => ({
  merchantId: 'm1',
  currency: 'INR',
  reference: 'r',
  lines: [
    { account: 'gateway_receivable', side: 'debit', amount: 100 },
    { account: 'customer_clearing', side: 'credit', amount: 100 },
  ],
});

describe('journal immutability via Mongo role', () => {
  it('allows insert and find', async () => {
    const col = app.db(DB).collection(JournalEntry.collection.name);
    await col.insertOne(entry());
    expect(await col.countDocuments({})).toBeGreaterThan(0);
  });

  it('rejects update and delete from the app user', async () => {
    const col = app.db(DB).collection(JournalEntry.collection.name);
    await expect(col.updateOne({}, { $set: { reference: 'tampered' } })).rejects.toMatchObject({
      code: 13,
    });
    await expect(col.updateMany({}, { $set: { 'lines.0.amount': 1 } })).rejects.toMatchObject({
      code: 13,
    });
    await expect(col.deleteOne({})).rejects.toMatchObject({ code: 13 });
    await expect(col.deleteMany({})).rejects.toMatchObject({ code: 13 });
    await expect(col.drop()).rejects.toMatchObject({ code: 13 });
  });

  it('can still write to other collections and the validator still rejects unbalanced inserts', async () => {
    await app.db(DB).collection('merchants').insertOne({ merchantId: 'm1' });
    const bad = { ...entry(), lines: [entry().lines[0], { ...entry().lines[1], amount: 5 }] };
    await expect(
      app.db(DB).collection(JournalEntry.collection.name).insertOne(bad),
    ).rejects.toMatchObject({ code: 121 });
  });
});

describe('change streams via Mongo role (F3)', () => {
  it('lets the app user watch payments, which the live stream needs', async () => {
    const stream = app.db(DB).collection(Payment.collection.name).watch([]);
    const first = stream.tryNext(); // opening the cursor is what the privilege check guards
    await expect(first).resolves.toBeNull();
    await stream.close();
  });

  it('does not let it watch the journal or the whole database', async () => {
    const journal = app.db(DB).collection(JournalEntry.collection.name).watch([]);
    await expect(journal.tryNext()).rejects.toMatchObject({ code: 13 });
    await journal.close().catch(() => {});
    const everything = app.db(DB).watch([]);
    await expect(everything.tryNext()).rejects.toMatchObject({ code: 13 });
    await everything.close().catch(() => {});
  });
});
