// Ledger service: exact refusal wording, what makes a replay "the same posting", reversal rules and per-account sums.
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
const pair = (/** @type {number} */ amount, flip = false) => [
  { account: 'gateway_receivable', side: flip ? 'credit' : 'debit', amount },
  { account: 'customer_clearing', side: flip ? 'debit' : 'credit', amount },
];
const dup = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
/** @param {Promise<unknown>} p */
const failure = async (p) =>
  /** @type {any} */ (
    await p.then(
      () => null,
      (e) => e,
    )
  );

describe('replay rules', () => {
  it('the same key with the same lines returns the original entry', async () => {
    const m = await merchant();
    const a = await ledger.post(m, pair(500), { reference: 'r', idempotencyKey: 'k1' });
    const b = await ledger.post(m, pair(500), { reference: 'r', idempotencyKey: 'k1' });
    expect(String(b._id)).toBe(String(a._id));
  });

  it('the same key with a different amount, or the same amounts on swapped sides, is 422 with its message', async () => {
    const m = await merchant();
    await ledger.post(m, pair(500), { reference: 'r', idempotencyKey: 'k2' });
    for (const lines of [pair(501), pair(500, true)]) {
      const err = await failure(ledger.post(m, lines, { reference: 'r', idempotencyKey: 'k2' }));
      expect(err).toMatchObject({
        status: 422,
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency key reused with different lines',
      });
    }
  });

  it('losing a race to an identical post replays the winner; a duplicate with no winner is 409 LEDGER_DUPLICATE', async () => {
    const m = await merchant();
    const winner = await ledger.post(m, pair(700), { reference: 'r', idempotencyKey: 'k3' });
    vi.spyOn(repo, 'findByKey').mockResolvedValueOnce(null);
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(dup());
    const replayed = await ledger.post(m, pair(700), { reference: 'r', idempotencyKey: 'k3' });
    expect(String(replayed._id)).toBe(String(winner._id));

    vi.spyOn(repo, 'findByKey').mockResolvedValue(null);
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(dup());
    const err = await failure(ledger.post(m, pair(700), { reference: 'r', idempotencyKey: 'k4' }));
    expect(err).toMatchObject({
      status: 409,
      code: 'LEDGER_DUPLICATE',
      message: 'Duplicate ledger posting',
    });
  });

  it('an error that is not a duplicate key is rethrown as it is', async () => {
    const m = await merchant();
    vi.spyOn(repo, 'createEntry').mockRejectedValueOnce(new Error('disk on fire'));
    expect((await failure(ledger.post(m, pair(1), { reference: 'r' }))).message).toBe(
      'disk on fire',
    );
  });
});

describe('validation', () => {
  it('only debit and credit are sides', async () => {
    const m = await merchant();
    const ok = await ledger.post(m, pair(100), { reference: 'r' });
    expect(ok.lines.map((l) => l.side).sort()).toEqual(['credit', 'debit']);
    const bad = pair(100).map((l, i) => ({ ...l, side: i ? 'credit' : 'both' }));
    expect(await failure(ledger.post(m, bad, { reference: 'r' }))).toMatchObject({
      code: 'INVALID_LINES',
    });
    const empty = pair(100).map((l) => ({ ...l, side: '' }));
    expect(await failure(ledger.post(m, empty, { reference: 'r' }))).toMatchObject({
      code: 'INVALID_LINES',
    });
  });
});

describe('reversal', () => {
  it('names each refusal', async () => {
    const m = await merchant();
    const entry = await ledger.post(m, pair(300), { reference: 'r' });
    const id = String(entry._id);
    expect(await failure(ledger.reverse(m, '64b000000000000000000000', 'x'))).toMatchObject({
      status: 404,
      message: 'Journal entry not found',
    });
    const reversal = await ledger.reverse(m, id, 'x');
    expect(await failure(ledger.reverse(m, String(reversal._id), 'y'))).toMatchObject({
      status: 409,
      code: 'CANNOT_REVERSE_REVERSAL',
      message: 'A reversal cannot itself be reversed',
    });
    expect(await failure(ledger.reverse(m, id, 'again'))).toMatchObject({
      status: 409,
      code: 'ALREADY_REVERSED',
      message: 'Entry already reversed',
    });
  });
});

describe('balances', () => {
  it('reports debit and credit separately per account and the balance on the normal side', async () => {
    const m = await merchant();
    await ledger.post(m, pair(900), { reference: 'r' });
    await ledger.post(
      m,
      [
        { account: 'gateway_receivable', side: 'credit', amount: 200 },
        { account: 'customer_clearing', side: 'debit', amount: 200 },
      ],
      { reference: 'r2' },
    );
    const b = await ledger.getBalances(m);
    const gr = b.accounts.find((a) => a.account === 'gateway_receivable');
    const cc = b.accounts.find((a) => a.account === 'customer_clearing');
    expect(gr).toMatchObject({ debit: 900, credit: 200 });
    expect(cc).toMatchObject({ debit: 200, credit: 900 });
    expect(b.totalDebit).toBe(1100);
    expect(b.totalCredit).toBe(1100);
    expect(b.balanced).toBe(true);
  });
});
