// Regression (S1): two in-flight transactions posting for the same merchant must not conflict with each other.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { runTransaction } from '../src/db/transaction.js';
import * as ledger from '../src/services/ledgerService.js';
import { counterSnapshot } from '../src/lib/metrics.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const lines = (/** @type {number} */ amount) => [
  { account: 'gateway_receivable', side: 'debit', amount },
  { account: 'customer_clearing', side: 'credit', amount },
];

describe('posting for one merchant', () => {
  it('a second transaction posting while the first is still open does not hit a write conflict', async () => {
    const { merchantId } = await registerMerchant(app);
    /** @type {() => void} */
    let release = () => {};
    const bDone = new Promise((r) => (release = () => r(undefined)));
    /** @type {() => void} */
    let aHolding = () => {};
    const aReady = new Promise((r) => (aHolding = () => r(undefined)));

    // A posts and keeps its transaction open. If B conflicted with A, B could not finish until A commits,
    // so A's cap below only bounds the failure case; the passing case never waits for it.
    const a = runTransaction('contention_a', async (session) => {
      await ledger.post(merchantId, lines(1000), { reference: 'a', session });
      aHolding();
      await Promise.race([bDone, new Promise((r) => setTimeout(r, 4000))]);
    });
    await aReady;
    const b = runTransaction('contention_b', async (session) => {
      await ledger.post(merchantId, lines(2000), { reference: 'b', session });
      release();
    });
    await Promise.all([a, b]);

    expect(counterSnapshot('aegis_txn_retries_total', { name: 'contention_b' })).toBe(0);
    expect(counterSnapshot('aegis_txn_retries_total', { name: 'contention_a' })).toBe(0);
    const bal = await ledger.getBalances(merchantId);
    expect(bal.balanced).toBe(true);
  }, 20000);
});
