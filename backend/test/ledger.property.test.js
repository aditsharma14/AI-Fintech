// Property test: random sequences of postings and reversals always leave a balanced, derivable ledger.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import * as ledger from '../src/services/ledgerService.js';
import { CHART } from '../src/lib/chartOfAccounts.js';
import { JournalEntry } from '../src/models/journalEntry.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const account = fc.constantFrom(...CHART.map((a) => a.code));
// A "transfer": debit one account and credit another for the same amount, optionally split in two.
const transfer = fc.record({
  debit: account,
  credit: account,
  amount: fc.integer({ min: 2, max: 10_000_000 }),
  split: fc.boolean(),
});
const op = fc.oneof(
  fc.record({ kind: fc.constant(/** @type {'post'} */ ('post')), t: transfer }),
  fc.record({ kind: fc.constant(/** @type {'reverse'} */ ('reverse')), pick: fc.nat() }),
);

/** @param {{debit: string, credit: string, amount: number, split: boolean}} t */
function toLines(t) {
  if (!t.split) {
    return [
      { account: t.debit, side: 'debit', amount: t.amount },
      { account: t.credit, side: 'credit', amount: t.amount },
    ];
  }
  const half = Math.floor(t.amount / 2);
  return [
    { account: t.debit, side: 'debit', amount: t.amount },
    { account: t.credit, side: 'credit', amount: half },
    { account: 'merchant_balance', side: 'credit', amount: t.amount - half },
  ];
}

/** Applies the generated operations; reversing an already reversed entry is a legal, expected rejection. @param {string} merchantId @param {any[]} ops */
async function applyOps(merchantId, ops) {
  /** @type {string[]} */
  const reversible = [];
  for (const o of ops) {
    if (o.kind === 'post') {
      const e = await ledger.post(merchantId, toLines(o.t), { reference: 'prop' });
      reversible.push(String(e._id));
    } else if (reversible.length > 0) {
      await ledger
        .reverse(merchantId, reversible[o.pick % reversible.length], 'prop')
        .catch((err) => {
          expect(/** @type {{code: string}} */ (err).code).toBe('ALREADY_REVERSED');
        });
    }
  }
}

/** Each entry balances; returns the signed balance per account implied by the journal lines. @param {string} merchantId */
async function expectedBalances(merchantId) {
  const entries = await JournalEntry.find({ merchantId }).lean();
  const expected = new Map();
  for (const e of entries) {
    const sum = (/** @type {string} */ side) =>
      e.lines.filter((l) => l.side === side).reduce((t, l) => t + l.amount, 0);
    expect(sum('debit')).toBe(sum('credit'));
    for (const l of e.lines) {
      const normal = CHART.find((a) => a.code === l.account)?.normalSide;
      const signed = l.side === normal ? l.amount : -l.amount;
      expected.set(l.account, (expected.get(l.account) ?? 0) + signed);
    }
  }
  return expected;
}

describe('ledger properties', () => {
  it('every entry balances, trial balance is zero, balances equal the sum of lines', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 15 }), async (ops) => {
        const { merchantId } = await registerMerchant(app);
        await applyOps(merchantId, ops);
        const expected = await expectedBalances(merchantId);
        const { accounts, totalDebit, totalCredit, balanced } =
          await ledger.getBalances(merchantId);
        expect(balanced).toBe(true);
        expect(totalDebit).toBe(totalCredit);
        for (const a of accounts) expect(a.balance).toBe(expected.get(a.account) ?? 0);
      }),
      { numRuns: 30 },
    );
  });
});
