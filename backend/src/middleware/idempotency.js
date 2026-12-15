// Idempotency-Key middleware (rule 4): replay, reject reuse with a different body, block in-flight duplicates.
import { isDuplicateKey } from '../lib/mongoErrors.js';
import { createHash } from 'node:crypto';
import { badRequest, conflict, unprocessable } from '../lib/errors.js';
import { canonicalJson } from '../lib/canonicalJson.js';
import { getPrincipal } from '../lib/requestContext.js';
import * as repo from '../repositories/idempotencyRepo.js';

/** Persists the outcome BEFORE the client sees it, so a retry can never observe "in progress" after success.
 * @param {import('express').Response} res @param {import('express').NextFunction} next
 * @param {{ merchantId: string, key: string, owner: string }} lease */
function runAsOwner(res, next, { merchantId, key, owner }) {
  const send = res.json.bind(res);
  res.json = (body) => {
    const settle =
      res.statusCode >= 500
        ? repo.release(merchantId, key, owner) // server errors are not cached: the client may retry safely
        : repo.complete(merchantId, key, owner, { status: res.statusCode, body });
    settle.then(
      () => send(body),
      (err) => next(err),
    );
    return res;
  };
  next();
}

/** Decides what a duplicate begin means. Returns a lease token when this request may take over; otherwise replays or throws.
 * @param {string} merchantId @param {string} key @param {string} requestHash
 * @returns {Promise<{ replay: { responseStatus?: number | null, responseBody?: unknown } } | { owner: string }>} */
async function resolveDuplicate(merchantId, key, requestHash) {
  const existing = await repo.find(merchantId, key);
  if (!existing)
    throw conflict('Idempotency key is being released, retry', 'IDEMPOTENCY_IN_PROGRESS');
  if (existing.requestHash !== requestHash) {
    throw unprocessable(
      'Idempotency-Key was already used with a different request',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  if (existing.state !== 'in_progress') return { replay: existing };
  // A crashed request leaves the key in_progress; once its lease expires one retry may take it over.
  const taken = await repo.takeOver(merchantId, key, requestHash);
  if (taken) return { owner: taken };
  throw conflict(
    'A request with this Idempotency-Key is still in progress',
    'IDEMPOTENCY_IN_PROGRESS',
  );
}

/** @param {import("express").Request} req @returns {string} */
function fingerprint(req) {
  // Method + path are part of the fingerprint: the same key on another endpoint is a different request.
  return createHash('sha256')
    .update(`${req.method} ${req.baseUrl}${req.path}\n${canonicalJson(req.body)}`)
    .digest('hex');
}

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
    const requestHash = fingerprint(req);
    let owner;
    try {
      owner = await repo.begin(merchantId, key, requestHash);
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      const resolved = await resolveDuplicate(merchantId, key, requestHash);
      if ('replay' in resolved) {
        res.setHeader('Idempotent-Replayed', 'true');
        res.status(resolved.replay.responseStatus ?? 200).json(resolved.replay.responseBody);
        return;
      }
      owner = resolved.owner;
    }
    runAsOwner(res, next, { merchantId, key, owner });
  };
}
