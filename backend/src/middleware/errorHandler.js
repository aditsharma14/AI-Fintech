// The single error-handling middleware: maps AppError (and unknown errors) to the envelope.
import { AppError, RateLimitedError } from '../lib/errors.js';
import { fail } from '../lib/envelope.js';
import { logger } from '../lib/logger.js';

/** Server codes that mean "the database cannot serve this right now": shutdown, step-down, not primary, max-time expired. */
const TRANSIENT_CODES = new Set([50, 91, 189, 10107, 11600, 13435, 13436]);
const OUTAGE_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoTopologyClosedError',
  'MongoNotConnectedError',
]);

/** True when the error says Mongo is unreachable or temporarily unwritable (a retry later can succeed). @param {unknown} err */
export function isDatabaseOutage(err) {
  if (typeof err !== 'object' || err === null) return false;
  const { name, code } = /** @type {{ name?: string, code?: number }} */ (err);
  if (name && OUTAGE_NAMES.has(name)) return true;
  return name === 'MongoServerError' && code !== undefined && TRANSIENT_CODES.has(code);
}

/**
 * A database outage is the client's cue to retry, not an application bug; the message hides host details.
 * @param {unknown} err
 * @param {import('express').Response} res
 */
function replyUnavailable(err, res) {
  logger.warn(
    {
      err: {
        name: /** @type {Error} */ (err).name,
        code: /** @type {{ code?: number }} */ (err).code,
      },
    },
    'database unavailable',
  );
  res.set('Retry-After', '5');
  res
    .status(503)
    .json(fail('SERVICE_UNAVAILABLE', 'Service temporarily unavailable, retry shortly'));
}

/** @type {import('express').ErrorRequestHandler} */
export function errorHandler(err, _req, res, _next) {
  if (err instanceof AppError) {
    if (err instanceof RateLimitedError) res.set('Retry-After', String(err.retryAfterSeconds));
    res.status(err.status).json(fail(err.code, err.message));
    return;
  }
  // body-parser failures: too large and unparseable bodies are client errors, not 500s.
  if (err?.type === 'entity.too.large') {
    res.status(413).json(fail('PAYLOAD_TOO_LARGE', 'Request body is too large'));
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json(fail('INVALID_JSON', 'Request body is not valid JSON'));
    return;
  }
  if (isDatabaseOutage(err)) {
    replyUnavailable(err, res);
    return;
  }
  // Unknown errors may carry internals, so the client only sees a generic message.
  logger.error({ err: { message: err?.message, name: err?.name } }, 'unhandled error');
  res.status(500).json(fail('INTERNAL', 'Internal server error'));
}
