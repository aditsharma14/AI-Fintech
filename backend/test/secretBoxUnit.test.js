// secretBox pinned from outside: the on-disk format, the key derivation constants and key-id rule are rebuilt here with node:crypto, so a changed constant breaks stored secrets loudly.
import { describe, it, expect, afterEach } from 'vitest';
import { createCipheriv, createHash, hkdfSync } from 'node:crypto';
import {
  setSecretKeys,
  configureSecrets,
  sealSecret,
  openSecret,
  keyIdOf,
  isSealedWith,
  readKeys,
  writeKey,
} from '../src/lib/secretBox.js';

const DEV_DEFAULT = 'dev-only-secrets-encryption-key-change-me';
const KEY = 'test-encryption-key-not-a-real-secret';
afterEach(() => setSecretKeys({ current: DEV_DEFAULT }));

/** The documented format, built independently of the module under test. */
function sealByHand(/** @type {string} */ plain, /** @type {string} */ key) {
  const iv = Buffer.alloc(12, 7);
  const derived = Buffer.from(hkdfSync('sha256', key, 'aegis-secretbox', 'webhook-secrets-v1', 32));
  const cipher = createCipheriv('aes-256-gcm', derived, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const id = createHash('sha256').update(`id:${key}`).digest('hex').slice(0, 8);
  return `enc:v1:${id}:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

describe('secretBox format', () => {
  it('opens a value built by hand from the documented format and constants', () => {
    expect(openSecret(sealByHand('whsec_example_value', KEY), [KEY])).toBe('whsec_example_value');
  });

  it('writes enc:v1:<8 hex key id>:<12-byte iv>:<16-byte tag>:<ciphertext>', () => {
    const [scheme, version, id, iv, tag, ct, ...rest] = sealSecret('abc', KEY).split(':');
    expect([scheme, version, rest]).toEqual(['enc', 'v1', []]);
    expect(id).toBe(keyIdOf(KEY));
    expect(id).toMatch(/^[0-9a-f]{8}$/); // the id stays plain hex, it is not base64-encoded again
    expect(Buffer.from(iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(tag, 'base64')).toHaveLength(16);
    expect(Buffer.from(ct, 'base64')).toHaveLength(3);
  });

  it('derives the key id as the first 8 hex chars of sha256("id:" + key)', () => {
    const full = createHash('sha256').update(`id:${KEY}`).digest('hex');
    expect(keyIdOf(KEY)).toBe(full.slice(0, 8));
  });

  it('round-trips non-ASCII text as UTF-8 and never repeats an iv', () => {
    const text = 'सीक्रेट ₹ ünï';
    const a = sealSecret(text, KEY);
    expect(openSecret(a, [KEY])).toBe(text);
    expect(sealSecret(text, KEY)).not.toBe(a);
  });
});

describe('secretBox keys', () => {
  it('starts on the development key and reads and writes with it', () => {
    expect(readKeys()).toEqual([DEV_DEFAULT]);
    expect(writeKey()).toBe(DEV_DEFAULT);
    expect(openSecret(sealSecret('x'))).toBe('x');
  });

  it('configureSecrets takes the current key to write with and the previous one only to read', () => {
    configureSecrets({
      SECRETS_ENCRYPTION_KEY: 'key-current',
      SECRETS_ENCRYPTION_KEY_PREVIOUS: 'key-previous',
    });
    expect(writeKey()).toBe('key-current');
    expect(readKeys()).toEqual(['key-current', 'key-previous']);
    configureSecrets({ SECRETS_ENCRYPTION_KEY: 'key-current' });
    expect(readKeys()).toEqual(['key-current']);
  });

  it('tells which key a value was sealed with', () => {
    const stored = sealSecret('x', 'key-a');
    expect(isSealedWith(stored, 'key-a')).toBe(true);
    expect(isSealedWith(stored, 'key-b')).toBe(false);
    expect(isSealedWith('plain-legacy', 'key-a')).toBe(false);
  });

  it('refuses a value sealed under a key nobody configured, and one that was altered', () => {
    const stored = sealSecret('x', 'key-a');
    expect(() => openSecret(stored, ['key-b'])).toThrow(/no key with that id is configured/);
    const parts = stored.split(':');
    parts[5] = Buffer.from('tampered').toString('base64');
    expect(() => openSecret(parts.join(':'), ['key-a'])).toThrow(/altered or the key is wrong/);
  });

  it('passes a legacy plaintext value through unchanged', () => {
    expect(openSecret('whsec_legacy_plain', [KEY])).toBe('whsec_legacy_plain');
  });
});
