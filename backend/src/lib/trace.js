// W3C Trace Context (traceparent) propagation with AsyncLocalStorage: one trace id follows a request through logs and outbound calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/** @type {AsyncLocalStorage<{ traceId: string }>} */
const store = new AsyncLocalStorage();

export const newTraceId = () => randomBytes(16).toString('hex');
const newSpanId = () => randomBytes(8).toString('hex');

/**
 * Returns the trace id of a valid `00-<32 hex>-<16 hex>-<2 hex>` header, else null (all-zero ids are invalid per the spec).
 * @param {string | undefined} header
 */
export function parseTraceparent(header) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(header ?? '');
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return m[1];
}

/** @template T @param {string} traceId @param {() => T} fn @returns {T} */
export const runWithTrace = (traceId, fn) => store.run({ traceId }, fn);

/** @returns {string | undefined} */
export const currentTraceId = () => store.getStore()?.traceId;

/** Headers for an outbound call: same trace id, a fresh span id. Empty when there is no current trace. @returns {Record<string, string>} */
export function traceHeaders() {
  const traceId = currentTraceId();
  return traceId ? { traceparent: `00-${traceId}-${newSpanId()}-01` } : {};
}

/** Express middleware: continue the caller's trace or start one, and echo it as X-Trace-Id. @returns {import('express').RequestHandler} */
export function tracing() {
  return (req, res, next) => {
    const traceId = parseTraceparent(req.header('traceparent')) ?? newTraceId();
    res.set('X-Trace-Id', traceId);
    runWithTrace(traceId, next);
  };
}
