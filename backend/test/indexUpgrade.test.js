// Starting on a database made before the one-row-per-account reset index must upgrade it, not crash (audit round 2, item 8 follow-up; found by the compose stack).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { PasswordReset } from '../src/models/passwordReset.js';
import { ensureIndexes } from '../src/models/index.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);

describe('an older database with a plain userId index and several reset rows per account', () => {
  it('is upgraded on start: one row per account is kept (the newest) and the unique index exists', async () => {
    const col = PasswordReset.collection;
    await col.dropIndexes();
    await col.createIndex({ tokenHash: 1 }, { unique: true });
    await col.createIndex({ userId: 1 });
    const userId = new mongoose.Types.ObjectId();
    const old = new Date(Date.now() - 60_000);
    const fresh = new Date();
    await col.insertMany([
      { userId, tokenHash: 'a', expiresAt: fresh, usedAt: null, createdAt: old, updatedAt: old },
      {
        userId,
        tokenHash: 'b',
        expiresAt: fresh,
        usedAt: null,
        createdAt: fresh,
        updatedAt: fresh,
      },
    ]);

    await ensureIndexes();

    const rows = await col.find({ userId }).toArray();
    expect(rows.map((r) => r.tokenHash)).toEqual(['b']);
    const idx = (await col.indexes()).find((i) => i.name === 'userId_unique');
    expect(idx?.unique).toBe(true);
  });
});
