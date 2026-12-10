// Webhook signature unit tests: valid, tampered, wrong secret, stale, malformed, missing.
import { describe, it, expect } from 'vitest';
import { signHeader, verifySignature } from '../src/lib/webhookSignature.js';

const body = '{"id":"evt_1"}';
const now = 1_800_000_000_000;

describe('verifySignature', () => {
  it('accepts a fresh, correctly signed body', () => {
    expect(verifySignature('s3cret', signHeader('s3cret', body, now), body, now)).toEqual({
      ok: true,
    });
  });
  it('rejects a tampered body, wrong secret, missing and malformed headers', () => {
    const h = signHeader('s3cret', body, now);
    expect(verifySignature('s3cret', h, body + ' ', now)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verifySignature('other', h, body, now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySignature('s3cret', undefined, body, now)).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(verifySignature('s3cret', 'garbage', body, now)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
  it('rejects timestamps older than 5 minutes (and from the future) but accepts 4m59s', () => {
    expect(verifySignature('s', signHeader('s', body, now - 299_000), body, now)).toEqual({
      ok: true,
    });
    expect(verifySignature('s', signHeader('s', body, now - 301_000), body, now)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(verifySignature('s', signHeader('s', body, now + 301_000), body, now)).toEqual({
      ok: false,
      reason: 'stale',
    });
  });
  it('a replayed old signature cannot be given a fresh timestamp', () => {
    const old = signHeader('s', body, now - 400_000);
    const forged = old.replace(/t=\d+/, `t=${Math.floor(now / 1000)}`);
    expect(verifySignature('s', forged, body, now)).toEqual({ ok: false, reason: 'mismatch' });
  });
});

describe('secret rotation: two active secrets (Q4)', () => {
  it('signs with every active secret, newest first', () => {
    const h = signHeader(['new-secret', 'old-secret'], body, now);
    expect(h.match(/v1=/g)).toHaveLength(2);
    expect(h.startsWith(`t=${now / 1000},v1=`)).toBe(true);
  });

  it('a receiver that knows only the old secret, or only the new one, accepts the overlap header', () => {
    const h = signHeader(['new-secret', 'old-secret'], body, now);
    expect(verifySignature('old-secret', h, body, now)).toEqual({ ok: true });
    expect(verifySignature('new-secret', h, body, now)).toEqual({ ok: true });
  });

  it('a sender rotating mid-flight: the receiver holding both secrets accepts either signature', () => {
    const oldOnly = signHeader('old-secret', body, now);
    const newOnly = signHeader('new-secret', body, now);
    for (const h of [oldOnly, newOnly])
      expect(verifySignature(['new-secret', 'old-secret'], h, body, now)).toEqual({ ok: true });
  });

  it('rejects a header that matches none of the active secrets, and one that is stale', () => {
    const h = signHeader(['new-secret', 'old-secret'], body, now);
    expect(verifySignature(['retired-secret'], h, body, now)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verifySignature(['new-secret'], h, body, now + 301_000)).toEqual({
      ok: false,
      reason: 'stale',
    });
  });

  it('with no secret configured nothing verifies', () => {
    expect(verifySignature([], signHeader('s', body, now), body, now)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });
});
