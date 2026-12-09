// Transaction wrapper: counts attempts and retries per named transaction so write-conflict storms are visible (S1).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { runTransaction } from '../src/db/transaction.js';
import { renderMetrics, counterSnapshot } from '../src/lib/metrics.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);

const transient = () => {
  const e = new mongoose.mongo.MongoServerError({ message: 'WriteConflict', code: 112 });
  e.addErrorLabel('TransientTransactionError');
  return e;
};

describe('runTransaction', () => {
  it('returns the result and counts one attempt, no retry, on a clean run', async () => {
    const before = counterSnapshot('aegis_txn_retries_total', { name: 'clean' });
    const r = await runTransaction('clean', async () => 42);
    expect(r).toBe(42);
    expect(counterSnapshot('aegis_txn_attempts_total', { name: 'clean' })).toBe(1);
    expect(counterSnapshot('aegis_txn_retries_total', { name: 'clean' })).toBe(before);
  });

  it('counts a retry when the first attempt hits a transient error, and exposes it in /metrics text', async () => {
    let calls = 0;
    const r = await runTransaction('flaky', async () => {
      calls += 1;
      if (calls === 1) throw transient();
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(counterSnapshot('aegis_txn_attempts_total', { name: 'flaky' })).toBe(2);
    expect(counterSnapshot('aegis_txn_retries_total', { name: 'flaky' })).toBe(1);
    expect(renderMetrics([])).toContain('aegis_txn_retries_total{name="flaky"} 1');
  });

  it('does not retry a non-transient error and rethrows it', async () => {
    await expect(
      runTransaction('boom', async () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    expect(counterSnapshot('aegis_txn_attempts_total', { name: 'boom' })).toBe(1);
    expect(mongoose.connection.readyState).toBe(1);
  });
});
