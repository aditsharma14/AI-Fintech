// Nonce-based Content-Security-Policy for the few responses that carry HTML: no 'unsafe-inline', no 'unsafe-eval'.
import { randomBytes } from 'node:crypto';

/** A fresh, unguessable value per response; reusing one would defeat it. */
export const newNonce = () => randomBytes(16).toString('base64');

/** @param {string} nonce */
export const cspFor = (nonce) =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
