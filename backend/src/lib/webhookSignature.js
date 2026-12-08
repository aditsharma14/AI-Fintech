// HMAC-SHA256 webhook signing/verification with a timestamp window; shared by the API and mockgw (rule 5).
import { createHmac } from 'node:crypto';
import { safeEqual } from './crypto.js';

export const SIGNATURE_HEADER = 'x-aegis-signature';
export const TOLERANCE_SECONDS = 5 * 60;

/** Signs `${timestamp}.${rawBody}` so the timestamp cannot be replaced without invalidating the signature. */
/** @param {string} secret @param {number} timestamp unix seconds @param {string} rawBody */
export function computeSignature(secret, timestamp, rawBody) {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** @param {string} secret @param {string} rawBody @param {number} [nowMs] @returns {string} header value */
export function signHeader(secret, rawBody, nowMs = Date.now()) {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${computeSignature(secret, t, rawBody)}`;
}

/**
 * @param {string} secret
 * @param {string | undefined} header `t=<unix>,v1=<hex>`
 * @param {string} rawBody the exact bytes received, not re-serialised JSON
 * @param {number} [nowMs]
 * @returns {{ ok: true } | { ok: false, reason: 'missing' | 'malformed' | 'stale' | 'mismatch' }}
 */
export function verifySignature(secret, header, rawBody, nowMs = Date.now()) {
  if (!header) return { ok: false, reason: 'missing' };
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=', 2)));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || typeof parts.v1 !== 'string')
    return { ok: false, reason: 'malformed' };
  if (Math.abs(nowMs / 1000 - t) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale' };
  return safeEqual(parts.v1, computeSignature(secret, t, rawBody))
    ? { ok: true }
    : { ok: false, reason: 'mismatch' };
}
