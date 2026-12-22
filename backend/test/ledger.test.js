// Ledger service tests: balance rule, idempotency, reversal, tenancy, DB-level enforcement.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import * as ledger from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { JournalEntry } from '../src/models/journalEntry.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** @returns {Promise<string>} */
async function newMerchant() {
  return (await registerMerchant(app)).merchantId;
}

const capture = (/** @type {number} */ amount) => [
  { account: 'gateway_receivable', side: 'debit', amount },
  { account: 'customer_clearing', side: 'credit', amount },
];

describe('chart of accounts', () => {
  it('registration creates the chart: six posting accounts, bank (D29) and disputes_held (D71)', async () => {
    const m = await newMerchant();
    const { accounts } = await ledger.getBalances(m);
    expect(accounts.map((a) => a.account).sort()).toEqual(
      [
        'bank',
        'customer_clearing',
        'disputes_held',
        'fees_expense',
        'gateway_receivable',
        'gst_on_fees',
        'merchant_balance',
        'refunds_payable',
      ].sort(),
    );
  });
});

describe('post', () => {
  it('posts a balanced entry and derives balances', async () => {
    const m = await newMerchant();
    await ledger.post(m, capture(5000), { reference: 'p1' });
    expect(await ledger.getAccountBalance(m, 'gateway_receivable')).toBe(5000);
    expect(await ledger.getAccountBalance(m, 'customer_clearing')).toBe(5000);
  });

  it('rejects unbalanced, float and negative amounts', async () => {
    const m = await newMerchant();
    const bad = [
      [
        { account: 'gateway_receivable', side: 'debit', amount: 100 },
        { account: 'customer_clearing', side: 'credit', amount: 99 },
      ],
      capture(10.5),
      capture(-5),
      capture(0),
    ];
    for (const lines of bad)
      await expect(ledger.post(m, lines, { reference: 'x' })).rejects.toMatchObject({
        status: 400,
      });
    expect((await ledger.getBalances(m)).totalDebit).toBe(0);
  });

  it('replays the same idempotency key and rejects a different body', async () => {
    const m = await newMerchant();
    const a = await ledger.post(m, capture(700), { reference: 'p', idempotencyKey: 'k1' });
    const b = await ledger.post(m, capture(700), { reference: 'p', idempotencyKey: 'k1' });
    expect(String(b._id)).toBe(String(a._id));
    await expect(
      ledger.post(m, capture(701), { reference: 'p', idempotencyKey: 'k1' }),
    ).rejects.toMatchObject({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await ledger.getAccountBalance(m, 'gateway_receivable')).toBe(700);
  });

  it('concurrent posts with one key produce a single entry', async () => {
    const m = await newMerchant();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        ledger.post(m, capture(100), { reference: 'c', idempotencyKey: 'same' }),
      ),
    );
    expect(await JournalEntry.countDocuments({ merchantId: m })).toBe(1);
  });
});

describe('reverse', () => {
  it('mirrors the entry, nets balances to zero and keeps the original', async () => {
    const m = await newMerchant();
    const e = await ledger.post(m, capture(900), { reference: 'r' });
    const rev = await ledger.reverse(m, String(e._id), 'customer dispute');
    expect(String(rev.reversalOf)).toBe(String(e._id));
    expect(await ledger.getAccountBalance(m, 'gateway_receivable')).toBe(0);
    expect(await JournalEntry.countDocuments({ merchantId: m })).toBe(2);
  });

  it('cannot reverse twice, reverse a reversal, or reverse another merchant entry', async () => {
    const m = await newMerchant();
    const other = await newMerchant();
    const e = await ledger.post(m, capture(10), { reference: 'r' });
    const rev = await ledger.reverse(m, String(e._id), 'x');
    await expect(ledger.reverse(m, String(e._id), 'again')).rejects.toMatchObject({
      code: 'ALREADY_REVERSED',
    });
    await expect(ledger.reverse(m, String(rev._id), 'again')).rejects.toMatchObject({
      code: 'CANNOT_REVERSE_REVERSAL',
    });
    await expect(ledger.reverse(other, String(e._id), 'steal')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('database-level guarantees', () => {
  it('refuses update and delete through the model before Mongo is even asked', async () => {
    const m = await newMerchant();
    const e = await ledger.post(m, capture(100), { reference: 'hook' });
    await expect(JournalEntry.updateOne({ _id: e._id }, { reference: 'x' })).rejects.toThrow(
      /immutable/,
    );
    await expect(JournalEntry.deleteOne({ _id: e._id })).rejects.toThrow(/immutable/);
  });

  it('rejects an unbalanced insert even when the service is bypassed', async () => {
    const m = await newMerchant();
    await expect(
      JournalEntry.collection.insertOne({
        merchantId: new mongoose.Types.ObjectId(m),
        currency: 'INR',
        reference: 'raw',
        lines: [
          { account: 'gateway_receivable', side: 'debit', amount: 100 },
          { account: 'customer_clearing', side: 'credit', amount: 1 },
        ],
      }),
    ).rejects.toMatchObject({ code: 121 });
  });

  /** @param {object[]} lines @param {Record<string, unknown>} [extra] */
  const rawInsert = async (lines, extra = {}) =>
    JournalEntry.collection.insertOne({
      merchantId: new mongoose.Types.ObjectId(await newMerchant()),
      currency: 'INR',
      reference: 'raw-shape',
      lines,
      ...extra,
    });

  it.each([
    [
      'zero amounts',
      [
        { account: 'gateway_receivable', side: 'debit', amount: 0 },
        { account: 'customer_clearing', side: 'credit', amount: 0 },
      ],
    ],
    [
      'a negative line that still balances',
      [
        { account: 'gateway_receivable', side: 'debit', amount: 100 },
        { account: 'gateway_receivable', side: 'debit', amount: -50 },
        { account: 'customer_clearing', side: 'credit', amount: 50 },
      ],
    ],
    [
      'fractional amounts',
      [
        { account: 'gateway_receivable', side: 'debit', amount: 10.5 },
        { account: 'customer_clearing', side: 'credit', amount: 10.5 },
      ],
    ],
    [
      'string amounts',
      [
        { account: 'gateway_receivable', side: 'debit', amount: '100' },
        { account: 'customer_clearing', side: 'credit', amount: '100' },
      ],
    ],
    [
      'an unknown account code',
      [
        { account: 'cash', side: 'debit', amount: 100 },
        { account: 'customer_clearing', side: 'credit', amount: 100 },
      ],
    ],
    [
      'an invalid side',
      [
        { account: 'gateway_receivable', side: 'both', amount: 100 },
        { account: 'customer_clearing', side: 'credit', amount: 100 },
      ],
    ],
    [
      'a line missing its side',
      [
        { account: 'gateway_receivable', amount: 100 },
        { account: 'customer_clearing', side: 'credit', amount: 100 },
      ],
    ],
  ])('rejects %s inserted through the raw driver', async (_name, lines) => {
    await expect(rawInsert(lines)).rejects.toMatchObject({ code: 121 });
  });

  it('accepts a well-formed entry and large integer amounts (stored as doubles by the driver)', async () => {
    const res = await rawInsert([
      { account: 'gateway_receivable', side: 'debit', amount: 5_000_000_000 },
      { account: 'customer_clearing', side: 'credit', amount: 5_000_000_000 },
    ]);
    expect(res.acknowledged).toBe(true);
    // Written around the app, so it has no balance snapshot: remove it to keep the invariant checks below clean.
    await JournalEntry.collection.deleteOne({ _id: res.insertedId });
  });

  it('invariant check is clean normally and flags an entry written with validation bypassed', async () => {
    expect(await checkInvariants()).toEqual([]);
    const m = await newMerchant();
    await JournalEntry.collection.insertOne(
      {
        merchantId: new mongoose.Types.ObjectId(m),
        currency: 'INR',
        reference: 'corrupt',
        lines: [
          { account: 'gateway_receivable', side: 'debit', amount: 100 },
          { account: 'customer_clearing', side: 'credit', amount: 1 },
        ],
      },
      { bypassDocumentValidation: true },
    );
    const problems = await checkInvariants();
    expect(problems.some((p) => p.includes('debits 100 != credits 1'))).toBe(true);
    expect(problems.some((p) => p.includes(`merchant ${m}: trial balance off`))).toBe(true);
  });
});
