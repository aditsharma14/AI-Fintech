// The retry and durability policy for Mongo is explicit in code, not left to driver defaults (S3, D36).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { withCountedTransaction, TRANSACTION_OPTIONS } from '../src/db/transaction.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);

describe('connection policy', () => {
  it('retries reads and writes once, waits up to 30 s for a primary, and acknowledges writes only when a majority has them', () => {
    const o = mongoose.connection.getClient().options;
    expect(o.retryWrites).toBe(true);
    expect(o.retryReads).toBe(true);
    expect(o.serverSelectionTimeoutMS).toBe(30000);
    expect(o.writeConcern?.w).toBe('majority');
  });
});

describe('transaction policy', () => {
  it('every transaction commits with majority write concern and snapshot reads unless the caller says otherwise', async () => {
    expect(TRANSACTION_OPTIONS.writeConcern).toEqual({ w: 'majority' });
    expect(TRANSACTION_OPTIONS.readConcern).toEqual({ level: 'snapshot' });
    /** @type {unknown} */
    let seen;
    const fake = /** @type {import('mongoose').ClientSession} */ (
      /** @type {unknown} */ ({
        withTransaction: async (
          /** @type {() => Promise<void>} */ fn,
          /** @type {unknown} */ opts,
        ) => {
          seen = opts;
          await fn();
        },
      })
    );
    await withCountedTransaction(fake, 'policy', async () => {});
    expect(seen).toMatchObject({
      writeConcern: { w: 'majority' },
      readConcern: { level: 'snapshot' },
    });
  });
});
