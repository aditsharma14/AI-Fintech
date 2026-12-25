// Rate-limit middleware factory: atomic Mongo counter per (key, fixed window); over the limit -> 429 + Retry-After.
import { isDuplicateKey } from '../lib/mongoErrors.js';
import { createHash } from 'node:crypto';
import { RateLimit } from '../models/rateLimit.js';
import { RateLimitedError } from '../lib/errors.js';
import { tag } from '../lib/policy.js';

/** Hashes caller-supplied parts (emails) so they are never stored as plain keys. @param {string} s */
// Stryker disable next-line ArrowFunction: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant;
// pinned by rateLimitUnit.test.js (checked by hand-mutating it, D63)
export const hashPart = (s) => createHash('sha256').update(s).digest('hex').slice(0, 32);

/**
 * Counts one hit for `key`; returns how many hits this window has seen.
 * @param {string} key @param {number} windowMs
 */
async function hit(key, windowMs) {
  const now = Date.now();
  const windowStart = new Date(now - (now % windowMs));
  const expireAt = new Date(windowStart.getTime() + windowMs * 2);
  for (let attempt = 0; ; attempt++) {
    try {
      const doc = await RateLimit.findOneAndUpdate(
        { key, windowStart },
        { $inc: { count: 1 }, $setOnInsert: { expireAt } },
        { upsert: true, new: true },
      );
      return {
        count: doc.count,
        retryAfterSeconds: Math.max(1, Math.ceil((windowStart.getTime() + windowMs - now) / 1000)),
      };
    } catch (err) {
      // Two first-hits racing on the upsert: the loser retries and increments the winner's document.
      const dup = isDuplicateKey(err);
      if (!dup || attempt >= 3) throw err;
    }
  }
}

/**
 * @param {{ name: string, limit: number, windowSeconds: number, keyOf: (req: import('express').Request) => string }} opts
 * @returns {import('express').RequestHandler}
 */
export function rateLimit({ name, limit, windowSeconds, keyOf }) {
  /** @type {import('../lib/policy.js').Handler} */
  const handler = async (req, _res, next) => {
    const { count, retryAfterSeconds } = await hit(`${name}:${keyOf(req)}`, windowSeconds * 1000);
    if (count > limit) throw new RateLimitedError(retryAfterSeconds);
    next();
  };
  return tag(handler, { kind: 'rateLimit', name });
}
