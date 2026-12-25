// Ledger rules: post balanced entries, reverse them, derive balances. The only writer of journal entries.
import { isDuplicateKey } from '../lib/mongoErrors.js';
import { z } from 'zod';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.js';
import { CHART, ACCOUNT_CODES } from '../lib/chartOfAccounts.js';
import { CURRENCY, paiseSchema } from '../lib/money.js';
import * as repo from '../repositories/ledgerRepo.js';

/** @typedef {import('mongoose').ClientSession} Session */
/** @typedef {{ account: string, side: 'debit' | 'credit', amount: number }} Line */

// Stryker disable next-line ObjectLiteral: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by ledgerMessages.test.js and ledgerUnit.test.js (checked by hand-mutating it, D63)
const lineSchema = z.object({
  account: z.enum(/** @type {[string, ...string[]]} */ (ACCOUNT_CODES)),
  // Stryker disable next-line ArrayDeclaration,StringLiteral: static: evaluated at module load, which the Stryker vitest runner does not
  // reload per mutant; pinned by ledgerMessages.test.js (checked by hand-mutating it, D63)
  side: z.enum(['debit', 'credit']),
  amount: paiseSchema,
});

/** @param {string} merchantId @param {Session} [session] */
export async function createChart(merchantId, session) {
  await repo.createAccounts(
    CHART.map((a) => ({ ...a, merchantId, currency: CURRENCY })),
    session,
  );
}

/** Gives a merchant created before a chart account existed that account (D71). @param {string} merchantId @param {Session} [session] */
export async function ensureChart(merchantId, session) {
  await repo.ensureAccounts(
    CHART.map((a) => ({ ...a, merchantId, currency: CURRENCY })),
    session,
  );
}

/** @param {Line[]} lines */
function totals(lines) {
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    if (l.side === 'debit') debit += l.amount;
    else credit += l.amount;
  }
  return { debit, credit };
}

/** @param {Line[]} lines */
// Stryker disable next-line ArrowFunction: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by ledgerMessages.test.js (replay rules) (checked by hand-mutating it, D63)
const canonical = (lines) => JSON.stringify(lines.map((l) => [l.account, l.side, l.amount]));

/**
 * Posts one balanced entry. With an idempotencyKey a retry returns the original entry.
 * Pass `session` to make the posting part of the caller's transaction (rule 6).
 * @param {string} merchantId
 * @param {unknown} rawLines
 * @param {{ idempotencyKey?: string, reference: string, session?: Session }} opts
 */
export async function post(merchantId, rawLines, opts) {
  const parsed = z.array(lineSchema).min(2).safeParse(rawLines);
  if (!parsed.success)
    throw badRequest(parsed.error.issues[0]?.message ?? 'invalid lines', 'INVALID_LINES');
  const lines = parsed.data;
  const { debit, credit } = totals(lines);
  if (debit !== credit)
    throw badRequest(`Unbalanced entry: debits ${debit} != credits ${credit}`, 'UNBALANCED_ENTRY');

  if (opts.idempotencyKey) {
    const existing = await repo.findByKey(merchantId, opts.idempotencyKey, opts.session);
    if (existing) return replay(existing, lines);
  }
  try {
    return await repo.createEntry(
      {
        merchantId,
        currency: CURRENCY,
        reference: opts.reference,
        idempotencyKey: opts.idempotencyKey,
        lines,
      },
      opts.session,
    );
  } catch (err) {
    return recoverDuplicate(err, merchantId, lines, opts);
  }
}

/** A duplicate posting is either a lost race with an identical post (replay the winner) or a real conflict. */
async function recoverDuplicate(
  /** @type {unknown} */ err,
  /** @type {string} */ merchantId,
  /** @type {Line[]} */ lines,
  /** @type {{ idempotencyKey?: string, session?: Session }} */ opts,
) {
  if (!isDuplicateKey(err)) throw err;
  if (opts.idempotencyKey && !opts.session) {
    const winner = await repo.findByKey(merchantId, opts.idempotencyKey);
    if (winner) return replay(winner, lines);
  }
  throw conflict('Duplicate ledger posting', 'LEDGER_DUPLICATE');
}

/** @template {{ lines: Line[] }} T @param {T} existing @param {Line[]} lines @returns {T} */
function replay(existing, lines) {
  if (canonical(existing.lines) !== canonical(lines)) {
    throw unprocessable('Idempotency key reused with different lines', 'IDEMPOTENCY_KEY_REUSED');
  }
  return existing;
}

/**
 * Corrects an entry by posting its mirror image; the original stays untouched (rule 2).
 * @param {string} merchantId @param {string} entryId @param {string} reason @param {{ session?: Session }} [opts]
 */
export async function reverse(merchantId, entryId, reason, opts = {}) {
  const original = await repo.findEntry(merchantId, entryId, opts.session);
  if (!original) throw notFound('Journal entry not found');
  if (original.reversalOf)
    throw conflict('A reversal cannot itself be reversed', 'CANNOT_REVERSE_REVERSAL');
  const mirrored = original.lines.map((l) => ({
    account: l.account,
    side: l.side === 'debit' ? 'credit' : 'debit',
    amount: l.amount,
  }));
  try {
    return await repo.createEntry(
      {
        merchantId,
        currency: original.currency,
        reference: original.reference,
        reversalOf: original._id,
        reason,
        lines: mirrored,
      },
      opts.session,
    );
  } catch (err) {
    // The unique index on reversalOf is what makes double-reversal impossible under concurrency.
    if (isDuplicateKey(err)) throw conflict('Entry already reversed', 'ALREADY_REVERSED');
    throw err;
  }
}

/**
 * Balances per account, derived from journal lines (signed by the account's normal side).
 * @param {string} merchantId
 */
export async function getBalances(merchantId) {
  const [accounts, sums] = await Promise.all([
    repo.listAccounts(merchantId),
    repo.sumsByAccount(merchantId),
  ]);
  let totalDebit = 0;
  let totalCredit = 0;
  const rows = accounts.map((a) => {
    const debit = sums.find((s) => s._id.account === a.code && s._id.side === 'debit')?.total ?? 0;
    const credit =
      sums.find((s) => s._id.account === a.code && s._id.side === 'credit')?.total ?? 0;
    totalDebit += debit;
    totalCredit += credit;
    const balance = a.normalSide === 'debit' ? debit - credit : credit - debit;
    return { account: a.code, type: a.type, normalSide: a.normalSide, debit, credit, balance };
  });
  return {
    currency: CURRENCY,
    accounts: rows,
    totalDebit,
    totalCredit,
    balanced: totalDebit === totalCredit,
  };
}

/** @param {string} merchantId @param {string} account */
export async function getAccountBalance(merchantId, account) {
  const { accounts } = await getBalances(merchantId);
  return accounts.find((a) => a.account === account)?.balance ?? 0;
}

/**
 * Public shape of a journal entry: no internal ids, keys or versions.
 * @param
 * {{ _id: unknown, reference?: string, reversalOf?: unknown, lines: { account: string, side: string, amount: number }[],
 *     createdAt?: Date }}
 * e
 */
// Stryker disable next-line ArrowFunction: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by ledgerUnit.test.js (checked by hand-mutating it, D63)
export const entryView = (e) => ({
  id: String(e._id),
  reference: String(e.reference ?? ''),
  reversalOf: e.reversalOf ? String(e.reversalOf) : null,
  lines: e.lines.map((l) => ({ account: l.account, side: l.side, amount: l.amount })),
  createdAt: e.createdAt,
});

/** @param {string} merchantId @param {{ limit: number, before?: string }} q */
export async function listEntries(merchantId, q) {
  const rows = await repo.listEntries(merchantId, q.limit + 1, q.before);
  const page = rows.slice(0, q.limit);
  return {
    entries: page.map(entryView),
    nextCursor: rows.length > q.limit ? String(page[page.length - 1]._id) : null,
  };
}
