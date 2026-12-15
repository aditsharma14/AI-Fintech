// The rate limiter's window arithmetic, stored document and race handling, checked directly (kills the mutants the HTTP tests miss).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { RateLimit } from '../src/models/rateLimit.js';
import { rateLimit, hashPart } from '../src/middleware/rateLimit.js';
import { RateLimitedError } from '../src/lib/errors.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

const WINDOW = 60;
const NOW = 1_800_000_000_000 + 17_000; // 17 s into a 60 s window (1.8e12 is a multiple of 60 000)
const WINDOW_START = NOW - 17_000;

/** @param {string} name @param {number} [limit] */
const limiter = (name, limit = 2) =>
  rateLimit({ name, limit, windowSeconds: WINDOW, keyOf: () => 'k' });
const call = (/** @type {ReturnType<typeof limiter>} */ mw) =>
  mw(/** @type {any} */ ({}), /** @type {any} */ ({}), () => {});

/** The error a call rejects with. @param {ReturnType<typeof rateLimit>} mw @returns {Promise<{ retryAfterSeconds: number }>} */
const rejection = (mw) =>
  Promise.resolve(call(mw)).then(
    () => Promise.reject(new Error('expected a rejection')),
    (/** @type {{ retryAfterSeconds: number }} */ e) => e,
  );

describe('hashPart', () => {
  it('is a stable 32-character hex digest that hides the input', () => {
    expect(hashPart('a@example.com')).toMatch(/^[0-9a-f]{32}$/);
    expect(hashPart('a@example.com')).toBe(hashPart('a@example.com'));
    expect(hashPart('a@example.com')).not.toBe(hashPart('b@example.com'));
  });
});

describe('fixed window arithmetic', () => {
  it('stores one document per window, aligned to the window, expiring two windows later, counting hits', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const mw = limiter('unit-a');
    await call(mw);
    await call(mw);
    const docs = await RateLimit.find({ key: 'unit-a:k' }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0].count).toBe(2);
    expect(docs[0].windowStart.getTime()).toBe(WINDOW_START);
    expect(docs[0].expireAt.getTime()).toBe(WINDOW_START + 2 * WINDOW * 1000);
  });

  it('a hit in the next window starts a new counter', async () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const mw = limiter('unit-b', 1);
    await call(mw);
    spy.mockReturnValue(NOW + WINDOW * 1000);
    await call(mw); // would throw 429 if it shared the first window's counter
    expect(await RateLimit.countDocuments({ key: 'unit-b:k' })).toBe(2);
  });

  it('over the limit throws 429 with the exact seconds left in the window', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const mw = limiter('unit-c', 1);
    await call(mw);
    const err = await rejection(mw);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterSeconds).toBe(43); // 60 s window, 17 s elapsed
  });

  it('never tells the caller to retry in less than one second', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(WINDOW_START + WINDOW * 1000 - 1); // 1 ms before the window ends
    const mw = limiter('unit-d', 0);
    const err = await rejection(mw);
    expect(err.retryAfterSeconds).toBe(1);
  });

  it('allows exactly `limit` hits and refuses the next', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const mw = limiter('unit-e', 2);
    await call(mw);
    await call(mw);
    await expect(call(mw)).rejects.toBeInstanceOf(RateLimitedError);
  });
});

describe('losing the first-hit upsert race', () => {
  const dup = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });

  it('retries up to three times, then gives up with the original error', async () => {
    const spy = vi
      .spyOn(RateLimit, 'findOneAndUpdate')
      .mockImplementation(/** @type {any} */ (() => Promise.reject(dup())));
    await expect(call(limiter('unit-f'))).rejects.toMatchObject({ code: 11000 });
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it('succeeds when the third retry wins', async () => {
    const real = RateLimit.findOneAndUpdate.bind(RateLimit);
    let n = 0;
    const spy = vi
      .spyOn(RateLimit, 'findOneAndUpdate')
      .mockImplementation(
        /** @type {any} */ (
          (/** @type {any[]} */ ...a) => (++n <= 3 ? Promise.reject(dup()) : real(...a))
        ),
      );
    await call(limiter('unit-g'));
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it('does not retry an error that is not a duplicate key', async () => {
    const spy = vi
      .spyOn(RateLimit, 'findOneAndUpdate')
      .mockImplementation(/** @type {any} */ (() => Promise.reject(new Error('boom'))));
    await expect(call(limiter('unit-h'))).rejects.toThrow('boom');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
