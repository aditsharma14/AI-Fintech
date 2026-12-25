// Live payment status over Server-Sent Events (F3): one stream per client, scoped to the caller's merchant, resumable with Last-Event-ID.
import { Router } from 'express';
import { AppError } from '../lib/errors.js';
import { getPrincipal } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import * as paymentRepo from '../repositories/paymentRepo.js';

/** Open streams per merchant; a stream decrements when its socket closes, however it closes. @type {Map<string, number>} */
const open = new Map();
export const openStreams = (/** @type {string} */ merchantId) => open.get(merchantId) ?? 0;

/** Mongo resume tokens travel as base64url JSON in the SSE id. @param {unknown} token */
const encode = (token) => Buffer.from(JSON.stringify(token)).toString('base64url');
/** @param {string | undefined} id */
function decode(id) {
  if (!id) return undefined;
  try {
    const t = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'));
    return t && typeof t === 'object' && typeof t._data === 'string' ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @typedef
 * {{ _id: unknown, operationType?: string, fullDocument?: { _id: unknown, status?: string, version?: number },
 *     updateDescription?: { updatedFields?: object } }}
 * ChangeEvent
 */

/** The SSE frame for a change-stream event, or null when it is not a status change. @param {ChangeEvent} c @returns {string | null} */
function frameFor(c) {
  const doc = c.fullDocument;
  const status = doc?.status;
  const touchesStatus = 'status' in (c.updateDescription?.updatedFields ?? {});
  if (!doc || !status || (c.operationType === 'update' && !touchesStatus)) return null;
  const data = JSON.stringify({
    id: String(doc._id),
    status,
    version: doc.version ?? 0,
  });
  return `id: ${encode(c._id)}\nevent: payment\ndata: ${data}\n\n`;
}

/**
 * Streams status changes for one merchant until the client leaves or the stream ages out.
 * @param {import('../config.js').Config} config
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} merchantId
 */
async function serveStream(config, req, res, merchantId) {
  const resumeAfter = decode(req.header('last-event-id'));
  /** @type {ReturnType<typeof paymentRepo.watchStatusChanges> | undefined} */
  let stream;
  let closed = false;
  const timers = /** @type {NodeJS.Timeout[]} */ ([]);
  const write = (/** @type {string} */ chunk) => {
    if (!closed) res.write(chunk);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    timers.forEach(clearTimeout);
    timers.forEach(clearInterval);
    void stream?.close().catch(() => {});
    open.set(merchantId, Math.max(0, openStreams(merchantId) - 1));
    res.end();
  };
  res.on('close', close);

  // Taken before "ready" goes out, so nothing written after the client is told it is live can be missed.
  // Also taken when resuming: if the token is refused (see the error handler) the live restart begins here, so nothing written after
  // "ready" is lost.
  // best effort: without it the stream starts when its cursor does
  const startAt = await paymentRepo.currentOperationTime().catch(() => undefined);
  if (closed) return;

  /** @param {unknown} token @param {import('mongodb').Timestamp} [at] */
  const start = (token, at) => {
    stream = paymentRepo.watchStatusChanges(merchantId, token, at);
    stream.on('change', (/** @type {ChangeEvent} */ c) => {
      const frame = frameFor(c);
      if (frame) write(frame);
    });
    stream.on('error', () => {
      // A resume token that fell out of the oplog: carry on live and tell the client to refetch what it may have missed.
      if (token) {
        void stream?.close().catch(() => {});
        write('event: reset\ndata: {}\n\n');
        start(undefined, startAt);
      } else close();
    });
  };
  start(resumeAfter, resumeAfter ? undefined : startAt);
  write(`event: ready\ndata: ${JSON.stringify({ resumed: Boolean(resumeAfter) })}\n\n`);
  timers.push(setInterval(() => write(': hb\n\n'), config.SSE_HEARTBEAT_MS));
  // Access tokens expire, so a stream does not outlive its welcome: the client reconnects with a fresh token and Last-Event-ID.
  timers.push(setTimeout(close, config.SSE_MAX_AGE_MS));
}

/** @param {import('../config.js').Config} config */
export function createPaymentStreamRouter(config) {
  const router = Router();
  router.use(authenticate(config), requirePermission('payments:read'));

  router.get('/', async (req, res) => {
    const { merchantId } = getPrincipal(req);
    if (openStreams(merchantId) >= config.SSE_MAX_STREAMS_PER_MERCHANT)
      throw new AppError(429, 'TOO_MANY_STREAMS', 'Too many open live streams for this merchant');
    open.set(merchantId, openStreams(merchantId) + 1);
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // nginx must not buffer the stream
    });
    res.flushHeaders();
    await serveStream(config, req, res, merchantId);
  });
  return router;
}
