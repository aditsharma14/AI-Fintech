// Small crypto helpers: random tokens and SHA-256 hashing for tokens we must look up by value.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** @param {number} [bytes] */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/** Fast hash is right here: inputs are 256-bit random, so brute force is infeasible (unlike passwords). */
/** @param {string} value */
export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** @param {string} a @param {string} b */
export function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
