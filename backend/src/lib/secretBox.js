// Encrypts secrets we must read back (webhook signing secrets) with AES-256-GCM; the key never lives in the database.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

// Stryker disable next-line StringLiteral: a module-load constant Stryker cannot re-evaluate per test; secretBoxUnit pins the literal
// prefix byte for byte
const PREFIX = 'enc:v1:';

// Stryker disable next-line ObjectLiteral,StringLiteral: module-load default; secretBoxUnit starts from it and asserts it reads and writes
/** @type {{ current: string, previous?: string }} */
let keys = { current: 'dev-only-secrets-encryption-key-change-me' };

/** Called once at startup with the configured keys. @param {{ current: string, previous?: string }} next */
export function setSecretKeys(next) {
  keys = next;
}

/** @param {{ SECRETS_ENCRYPTION_KEY: string, SECRETS_ENCRYPTION_KEY_PREVIOUS?: string }} config */
export function configureSecrets(config) {
  setSecretKeys({
    current: config.SECRETS_ENCRYPTION_KEY,
    previous: config.SECRETS_ENCRYPTION_KEY_PREVIOUS,
  });
}

/** @returns {string[]} the key to write with, then the one kept only for reading during a rotation */
export function readKeys() {
  return keys.previous ? [keys.current, keys.previous] : [keys.current];
}
export function writeKey() {
  return keys.current;
}

/** Short public id of a key, stored in the value so the right key is tried first. @param {string} key */
export function keyIdOf(key) {
  return createHash('sha256').update(`id:${key}`).digest('hex').slice(0, 8);
}

/** 32 bytes derived from the configured key material. @param {string} key */
function derive(key) {
  return Buffer.from(hkdfSync('sha256', key, 'aegis-secretbox', 'webhook-secrets-v1', 32));
}

/** @param {string} plain @param {string} [key] @returns {string} `enc:v1:<keyId>:<iv>:<tag>:<ciphertext>` */
export function sealSecret(plain, key = keys.current) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(key), iv);
  // Stryker disable next-line StringLiteral: an empty encoding falls back to utf8, the same bytes
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const b64 = (/** @type {Buffer} */ b) => b.toString('base64');
  const parts = [keyIdOf(key), b64(iv), b64(cipher.getAuthTag()), b64(ct)];
  return `${PREFIX}${parts.join(':')}`;
}

/** Whether a stored value is already encrypted with this key. @param {string} stored @param {string} key */
export function isSealedWith(stored, key) {
  return stored.startsWith(`${PREFIX}${keyIdOf(key)}:`);
}

/**
 * Decrypts with the first key whose id matches. A value without the prefix is a legacy plaintext secret and passes through.
 * @param {string} stored @param {string[]} [candidates]
 */
export function openSecret(stored, candidates = readKeys()) {
  if (!stored.startsWith(PREFIX)) return stored;
  const [keyId, iv, tag, ct] = stored.slice(PREFIX.length).split(':');
  const key = candidates.find((k) => keyIdOf(k) === keyId);
  if (!key) throw new Error('Cannot decrypt secret: no key with that id is configured');
  try {
    const decipher = createDecipheriv('aes-256-gcm', derive(key), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    throw new Error('Cannot decrypt secret: the value was altered or the key is wrong');
  }
}
