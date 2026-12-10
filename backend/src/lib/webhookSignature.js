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

/** One or more secrets, newest first; during a rotation both are active (Q4). @typedef {string | readonly string[]} Secrets */

/** @param {Secrets} secrets @returns {readonly string[]} */
const asList = (secrets) => (typeof secrets === 'string' ? [secrets] : secrets);

/**
 * Header value `t=<unix>,v1=<hex>[,v1=<hex>]`: one signature per active secret, so a receiver still holding the old
 * secret and one already holding the new one both verify during a rotation.
 * @param {Secrets} secrets @param {string} rawBody @param {number} [nowMs]
 */
export function signHeader(secrets, rawBody, nowMs = Date.now()) {
  const t = Math.floor(nowMs / 1000);
  const sigs = asList(secrets).map((secret) => `v1=${computeSignature(secret, t, rawBody)}`);
  return [`t=${t}`, ...sigs].join(',');
}

/** @param {string} header @returns {{ t: number, v1: string[] }} */
function parseHeader(header) {
  const pairs = header.split(',').map((p) => /** @type {[string, string]} */ (p.split('=', 2)));
  return {
    t: Number(pairs.find(([k]) => k === 't')?.[1]),
    v1: pairs.filter(([k]) => k === 'v1').map(([, v]) => v),
  };
}

/**
 * @param {Secrets} secrets every secret that is currently valid (accepts a signature made with any of them)
 * @param {string | undefined} header `t=<unix>,v1=<hex>` (v1 may repeat)
 * @param {string} rawBody the exact bytes received, not re-serialised JSON
 * @param {number} [nowMs]
 * @returns {{ ok: true } | { ok: false, reason: 'missing' | 'malformed' | 'stale' | 'mismatch' }}
 */
export function verifySignature(secrets, header, rawBody, nowMs = Date.now()) {
  if (!header) return { ok: false, reason: 'missing' };
  const { t, v1 } = parseHeader(header);
  if (!Number.isInteger(t) || v1.length === 0) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowMs / 1000 - t) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale' };
  const expected = asList(secrets).map((secret) => computeSignature(secret, t, rawBody));
  const matches = v1.some((got) => expected.some((want) => safeEqual(got, want)));
  return matches ? { ok: true } : { ok: false, reason: 'mismatch' };
}
