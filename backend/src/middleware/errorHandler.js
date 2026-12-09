// The single error-handling middleware: maps AppError (and unknown errors) to the envelope.
import { AppError, RateLimitedError } from '../lib/errors.js';
import { fail } from '../lib/envelope.js';
import { logger } from '../lib/logger.js';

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
  // Unknown errors may carry internals, so the client only sees a generic message.
  logger.error({ err: { message: err?.message, name: err?.name } }, 'unhandled error');
  res.status(500).json(fail('INTERNAL', 'Internal server error'));
}
