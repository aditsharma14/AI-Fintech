// Request deadline: answers 503 + Retry-After if a handler has not responded in time (a hung database must not hold sockets).
import { fail } from '../lib/envelope.js';

/** Paths that are meant to stay open. */
const EXEMPT = /^\/api\/v1\/payments\/stream(\/|$)/;

/** @param {{ REQUEST_TIMEOUT_MS: number }} config @returns {import('express').RequestHandler} */
export function deadline(config) {
  return (req, res, next) => {
    if (EXEMPT.test(req.originalUrl.split('?')[0])) return next();
    const timer = setTimeout(() => {
      if (res.headersSent) return;
      res.set('Retry-After', '5');
      res.status(503).json(fail('REQUEST_TIMEOUT', 'The request took too long, retry shortly'));
    }, config.REQUEST_TIMEOUT_MS);
    timer.unref();
    const stop = () => clearTimeout(timer);
    res.on('finish', stop);
    res.on('close', stop);
    next();
  };
}
