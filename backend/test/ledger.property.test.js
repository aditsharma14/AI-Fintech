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

describe('ledger properties', () => {
  it('every entry balances, trial balance is zero, balances equal the sum of lines', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 15 }), async (ops) => {
        const { merchantId } = await registerMerchant(app);
        /** @type {string[]} */
        const reversible = [];
        for (const o of ops) {
          if (o.kind === 'post') {
            const e = await ledger.post(merchantId, toLines(o.t), { reference: 'prop' });
            reversible.push(String(e._id));
          } else if (reversible.length > 0) {
            const id = reversible[o.pick % reversible.length];
            try {
              await ledger.reverse(merchantId, id, 'prop');
            } catch (err) {
              // Reversing twice is a legal, expected rejection; anything else is a bug.
              expect(/** @type {{code: string}} */ (err).code).toBe('ALREADY_REVERSED');
            }
          }
        }
        const entries = await JournalEntry.find({ merchantId }).lean();
        const expected = new Map();
        for (const e of entries) {
          const d = e.lines.filter((l) => l.side === 'debit').reduce((t, l) => t + l.amount, 0);
          const c = e.lines.filter((l) => l.side === 'credit').reduce((t, l) => t + l.amount, 0);
          expect(d).toBe(c);
          for (const l of e.lines) {
            const normal = CHART.find((a) => a.code === l.account)?.normalSide;
            const signed = l.side === normal ? l.amount : -l.amount;
            expected.set(l.account, (expected.get(l.account) ?? 0) + signed);
          }
        }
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
