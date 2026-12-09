// Idempotency-Key middleware (rule 4): replay, reject reuse with a different body, block in-flight duplicates.
import { createHash } from 'node:crypto';
import { badRequest, conflict, unprocessable } from '../lib/errors.js';
import { canonicalJson } from '../lib/canonicalJson.js';
import { getPrincipal } from '../lib/requestContext.js';
import * as repo from '../repositories/idempotencyRepo.js';

/** @param {unknown} err */
const isDuplicateKey = (err) => err instanceof Error && 'code' in err && err.code === 11000;

/**
 * Must run after authentication (needs the merchant) and body parsing.
 * @param {{ required?: boolean }} [opts]
 * @returns {import('express').RequestHandler}
 */
export function idempotent(opts = {}) {
  return async (req, res, next) => {
    const key = req.header('idempotency-key');
    if (!key) {
      if (opts.required)
        throw badRequest('Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED');
      return next();
    }
    if (key.length > 200) throw badRequest('Idempotency-Key too long', 'IDEMPOTENCY_KEY_INVALID');
    const { merchantId } = getPrincipal(req);
    // Method + path are part of the fingerprint: the same key on another endpoint is a different request.
    const requestHash = createHash('sha256')
      .update(`${req.method} ${req.baseUrl}${req.path}\n${canonicalJson(req.body)}`)
      .digest('hex');

    const idemKey = key; // narrowed to string here; closures lose that narrowing
    /** Wraps the response so the outcome is stored (under our lease token) before the client sees it. @param {string} owner */
    function runAsOwner(owner) {
      // Persist the outcome BEFORE the client sees it, so a retry can never observe "in progress" after success.
      const send = res.json.bind(res);
      res.json = (body) => {
        const settle =
          res.statusCode >= 500
            ? repo.release(merchantId, idemKey, owner) // server errors are not cached: the client may retry safely
            : repo.complete(merchantId, idemKey, owner, res.statusCode, body);
        settle.then(
          () => send(body),
          (err) => next(err),
        );
        return res;
      };
      next();
    }

    /** @type {string} */
    let token;
    try {
      token = await repo.begin(merchantId, key, requestHash);
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      const existing = await repo.find(merchantId, key);
      if (!existing)
        throw conflict('Idempotency key is being released, retry', 'IDEMPOTENCY_IN_PROGRESS');
      if (existing.requestHash !== requestHash) {
        throw unprocessable(
          'Idempotency-Key was already used with a different request',
          'IDEMPOTENCY_KEY_REUSED',
        );
      }
      if (existing.state === 'in_progress') {
        // A crashed request leaves the key in_progress; once its lease expires one retry may take it over.
        const taken = await repo.takeOver(merchantId, key, requestHash);
        if (taken) return runAsOwner(taken);
        throw conflict(
          'A request with this Idempotency-Key is still in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(existing.responseStatus ?? 200).json(existing.responseBody);
      return;
    }

    runAsOwner(token);
  };
}
