// Ledger service details the broader ledger tests do not pin down: validation messages, replay rules, pagination, view shape.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import * as ledger from '../src/services/ledgerService.js';
import * as repo from '../src/repositories/ledgerRepo.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

const merchant = async () => (await registerMerchant(app)).merchantId;
const lines = (/** @type {number} */ amount, side = 'debit') => [
  { account: 'gateway_receivable', side, amount },
  { account: 'customer_clearing', side: side === 'debit' ? 'credit' : 'debit', amount },
];

describe('post validation', () => {
  it('rejects fewer than two lines and unknown sides with INVALID_LINES and the validator message', async () => {
    const m = await merchant();
    const one = await ledger.post(m, [lines(100)[0]], { reference: 'r' }).catch((e) => e);
    expect(one).toMatchObject({ status: 400, code: 'INVALID_LINES' });
    expect(one.message).not.toBe('invalid lines');
    const bad = await ledger
      .post(
        m,
        lines(100).map((l) => ({ ...l, side: 'sideways' })),
        { reference: 'r' },
      )
      .catch((e) => e);
    expect(bad).toMatchObject({ code: 'INVALID_LINES' });
  });

  it('unbalanced lines name both totals', async () => {
    const m = await merchant();
    const err = await ledger
      .post(
        m,
        [
          { account: 'bank', side: 'debit', amount: 300 },
          { account: 'customer_clearing', side: 'credit', amount: 200 },
        ],
        { reference: 'r' },
      )
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'UNBALANCED_ENTRY' });
    expect(err.message).toContain('debits 300');
    expect(err.message).toContain('credits 200');
  });

  it('a credit-first entry counts the same as a debit-first one', async () => {
    const m = await merchant();
    const entry = await ledger.post(m, lines(500, 'credit'), { reference: 'credit-first' });
    expect(entry.lines).toHaveLength(2);
  });
});

describe('idempotent posting', () => {
  it('the same key and lines returns the first entry without a second write', async () => {
    const m = await merchant();
    const a = await ledger.post(m, lines(100), { reference: 'r', idempotencyKey: 'k1' });
    const create = vi.spyOn(repo, 'createEntry');
    const b = await ledger.post(m, lines(100), { reference: 'r', idempotencyKey: 'k1' });
    expect(String(b._id)).toBe(String(a._id));
    expect(create).not.toHaveBeenCalled();
  });

  it('the same key with different lines is IDEMPOTENCY_KEY_REUSED, and line order does not matter for equality only when identical', async () => {
    const m = await merchant();
    await ledger.post(m, lines(100), { reference: 'r', idempotencyKey: 'k2' });
    await expect(
      ledger.post(m, lines(200), { reference: 'r', idempotencyKey: 'k2' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('losing the insert race to an identical post replays the winner; an error that is not a duplicate is rethrown', async () => {
    const m = await merchant();
    const winner = await ledger.post(m, lines(100), { reference: 'r', idempotencyKey: 'k3' });
    const dup = Object.assign(new Error('E11000'), { code: 11000 });
    vi.spyOn(repo, 'findByKey').mockResolvedValueOnce(null); // the first look misses, as in a real race
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(dup);
    const replayed = await ledger.post(m, lines(100), { reference: 'r', idempotencyKey: 'k3' });
    expect(String(replayed._id)).toBe(String(winner._id));
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(new Error('disk full'));
    await expect(ledger.post(m, lines(100), { reference: 'r2' })).rejects.toThrow('disk full');
  });

  it('a duplicate without a key (or inside a caller transaction) is LEDGER_DUPLICATE, not a replay', async () => {
    const m = await merchant();
    const dup = Object.assign(new Error('E11000'), { code: 11000 });
    vi.spyOn(repo, 'createEntry').mockRejectedValue(dup);
    await expect(ledger.post(m, lines(100), { reference: 'r' })).rejects.toMatchObject({
      status: 409,
      code: 'LEDGER_DUPLICATE',
    });
    const find = vi.spyOn(repo, 'findByKey').mockResolvedValue(null);
    await expect(
      ledger.post(m, lines(100), {
        reference: 'r',
        idempotencyKey: 'k4',
        session: /** @type {any} */ ({}),
      }),
    ).rejects.toMatchObject({ code: 'LEDGER_DUPLICATE' });
    expect(find).toHaveBeenCalledTimes(1); // only the up-front lookup; no second lookup outside the caller's transaction
  });
});

describe('reversal', () => {
  it('a second reversal is ALREADY_REVERSED; another error is rethrown', async () => {
    const m = await merchant();
    const e = await ledger.post(m, lines(100), { reference: 'r' });
    await ledger.reverse(m, String(e._id), 'x');
    await expect(ledger.reverse(m, String(e._id), 'again')).rejects.toMatchObject({
      status: 409,
      code: 'ALREADY_REVERSED',
    });
    const e2 = await ledger.post(m, lines(100), { reference: 'r2' });
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(new Error('disk full'));
    await expect(ledger.reverse(m, String(e2._id), 'x')).rejects.toThrow('disk full');
  });
});

describe('balances and listing', () => {
  it('balanced is false when the books do not add up (debits differ from credits)', async () => {
    const m = await merchant();
    await ledger.post(m, lines(700), { reference: 'r' });
    expect((await ledger.getBalances(m)).balanced).toBe(true);
    vi.spyOn(repo, 'sumsByAccount').mockResolvedValue([
      { _id: { account: 'bank', side: 'debit' }, total: 5 },
    ]);
    expect((await ledger.getBalances(m)).balanced).toBe(false);
  });

  it('an account that does not exist has balance 0', async () => {
    const m = await merchant();
    expect(await ledger.getAccountBalance(m, 'no_such_account')).toBe(0);
    await ledger.post(m, lines(250), { reference: 'r' });
    expect(await ledger.getAccountBalance(m, 'gateway_receivable')).toBe(250);
  });

  it('entryView drops internals and defaults a missing reference to an empty string', () => {
    const view = ledger.entryView({
      _id: 'abc',
      lines: [{ account: 'bank', side: 'debit', amount: 1, ...{ extra: 'x' } }],
    });
    expect(view).toEqual({
      id: 'abc',
      reference: '',
      reversalOf: null,
      lines: [{ account: 'bank', side: 'debit', amount: 1 }],
      createdAt: undefined,
    });
  });

  it('pages by limit: exactly limit rows have no next cursor, one more row gives the cursor of the last row shown', async () => {
    const m = await merchant();
    for (let i = 0; i < 3; i++) await ledger.post(m, lines(100 + i), { reference: `p${i}` });
    const all = await ledger.listEntries(m, { limit: 3 });
    expect(all.entries).toHaveLength(3);
    expect(all.nextCursor).toBeNull();
    const first = await ledger.listEntries(m, { limit: 2 });
    expect(first.entries).toHaveLength(2);
    expect(first.nextCursor).toBe(first.entries[1].id);
    const rest = await ledger.listEntries(m, { limit: 2, before: first.nextCursor ?? undefined });
    expect(rest.entries).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
  });
});
