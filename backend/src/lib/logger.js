// Shared pino logger; redacts secret-bearing fields so they are never logged (rule 11).
import pino from 'pino';
import { currentTraceId } from './trace.js';

export const logger = pino({
  // Every log line inside a request or job carries its trace id.
  mixin: () => {
    const traceId = currentTraceId();
    return traceId ? { trace_id: traceId } : {};
  },
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: [
      'password',
      'token',
      'secret',
      'signature',
      'authorization',
      'req.headers.authorization',
      'req.headers.cookie',
    ],
    censor: '[redacted]',
  },
});
