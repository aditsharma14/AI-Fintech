// The single error-handling middleware: maps AppError (and unknown errors) to the envelope.
import { AppError } from '../lib/errors.js';
import { fail } from '../lib/envelope.js';
import { logger } from '../lib/logger.js';

/** @type {import('express').ErrorRequestHandler} */
export function errorHandler(err, _req, res, _next) {
  if (err instanceof AppError) {
    res.status(err.status).json(fail(err.code, err.message));
    return;
  }
  // Unknown errors may carry internals, so the client only sees a generic message.
  logger.error({ err: { message: err?.message, name: err?.name } }, 'unhandled error');
  res.status(500).json(fail('INTERNAL', 'Internal server error'));
}
