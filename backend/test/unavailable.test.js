// Mongo down or hung: 503 with Retry-After, a readiness probe that tells the truth, and a deadline on every request (D75).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { MongoNetworkError, MongoServerSelectionError, MongoServerError } from 'mongodb';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { deadline } from '../src/middleware/deadline.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { Payment } from '../src/models/payment.js';

/** @type {import('express').Express} */
let app;
/** @type {string} */
let token;
beforeAll(async () => {
  ({ app } = await startTestApp());
  token = (await registerMerchant(app)).token;
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

const bearer = () => ({ Authorization: `Bearer ${token}` });

/** @param {unknown} err */
function handle(err) {
  /** @type {{ status?: number, headers: Record<string, string>, body?: any }} */
  const out = { headers: {} };
  const res = {
    set: (/** @type {string} */ k, /** @type {string} */ v) => ((out.headers[k] = v), res),
    status: (/** @type {number} */ s) => ((out.status = s), res),
    json: (/** @type {unknown} */ b) => ((out.body = b), res),
  };
  errorHandler(err, /** @type {any} */ ({}), /** @type {any} */ (res), () => {});
  return out;
}

describe('database failures are 503 with Retry-After, not 500', () => {
  it.each([
    ['network error', new MongoNetworkError('connection reset')],
    ['no server selected', new MongoServerSelectionError('timed out', /** @type {any} */ ({}))],
    ['shutdown in progress', new MongoServerError({ code: 91, errmsg: 'shutdown in progress' })],
    ['primary stepped down', new MongoServerError({ code: 189, errmsg: 'stepped down' })],
    ['not writable primary', new MongoServerError({ code: 10107, errmsg: 'not primary' })],
    ['operation timed out', new MongoServerError({ code: 50, errmsg: 'MaxTimeMSExpired' })],
  ])('%s', (_name, err) => {
    const out = handle(err);
    expect(out.status).toBe(503);
    expect(out.headers['Retry-After']).toBe('5');
    expect(out.body).toMatchObject({ success: false, error: { code: 'SERVICE_UNAVAILABLE' } });
    expect(JSON.stringify(out.body)).not.toMatch(/connection reset|stepped down|mongodb/i); // no internals
  });

  it('an unrelated error is still a plain 500 and a duplicate-key error is not mistaken for an outage', () => {
    expect(handle(new Error('boom')).status).toBe(500);
    expect(handle(new MongoServerError({ code: 11000, errmsg: 'dup' })).status).toBe(500);
  });

  it('through the real stack: a read that hits a dead database answers 503 and the next call recovers', async () => {
    vi.spyOn(Payment, 'find').mockImplementationOnce(() => {
      throw new MongoNetworkError('ECONNRESET');
    });
    const down = await request(app).get('/api/v1/payments').set(bearer());
    expect(down.status).toBe(503);
    expect(down.headers['retry-after']).toBe('5');
    expect(down.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect((await request(app).get('/api/v1/payments').set(bearer())).status).toBe(200);
  });
});

describe('readiness', () => {
  it('/ready is 200 while Mongo answers and 503 with Retry-After when it does not; /health stays a pure liveness probe', async () => {
    const ok = await request(app).get('/api/v1/ready');
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'ready', mongo: 'ok' });
    const { default: mongoose } = await import('mongoose');
    vi.spyOn(/** @type {any} */ (mongoose.connection.db), 'command').mockRejectedValue(
      new MongoNetworkError('down'),
    );
    const down = await request(app).get('/api/v1/ready');
    expect(down.status).toBe(503);
    expect(down.headers['retry-after']).toBe('5');
    expect((await request(app).get('/api/v1/health')).status).toBe(200);
  });
});

describe('request deadline', () => {
  it('a hung database call is cut off with 503 + Retry-After at the deadline, and a fast one is untouched', async () => {
    const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', REQUEST_TIMEOUT_MS: '300' });
    const tight = createApp(config, { gatewayClient: fakeGateway() });
    // A query builder whose every step returns itself and whose result never arrives: a hung Mongo.
    const hung = /** @type {any} */ (
      new Proxy({}, { get: (_t, k) => (k === 'then' ? () => {} : () => hung) })
    );
    vi.spyOn(Payment, 'find').mockImplementationOnce(() => hung);
    const started = Date.now();
    const slow = await request(tight).get('/api/v1/payments').set(bearer());
    expect(Date.now() - started).toBeLessThan(3000);
    expect(slow.status).toBe(503);
    expect(slow.headers['retry-after']).toBe('5');
    expect(slow.body.error.code).toBe('REQUEST_TIMEOUT');
    // A fast request is untouched. Its budget must not be the 300 ms used to cut the hung one: on a loaded CI runner a real database call
    // can take longer than that, which made this assertion fail for reasons unrelated to the deadline (CI run 51427926315). Same code, roomy deadline.
    const roomy = createApp(
      loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', REQUEST_TIMEOUT_MS: '30000' }),
      { gatewayClient: fakeGateway() },
    );
    const fast = await request(roomy).get('/api/v1/payments').set(bearer());
    expect(fast.status).toBe(200);
    expect(fast.headers['retry-after']).toBeUndefined();
  });

  it('the event stream is exempt (it is meant to stay open) and a finished request clears its timer', () => {
    vi.useFakeTimers();
    try {
      const mw = deadline({ REQUEST_TIMEOUT_MS: 100 });
      const send = vi.fn();
      const mk = (/** @type {string} */ url) => {
        /** @type {Record<string, () => void>} */
        const on = {};
        const res = {
          headersSent: false,
          on: (/** @type {string} */ e, /** @type {() => void} */ f) => ((on[e] = f), res),
          set: () => res,
          status: () => res,
          json: send,
        };
        return { req: { originalUrl: url }, res, on };
      };
      const stream = mk('/api/v1/payments/stream?x=1');
      mw(/** @type {any} */ (stream.req), /** @type {any} */ (stream.res), () => {});
      vi.advanceTimersByTime(500);
      expect(send).not.toHaveBeenCalled();
      const done = mk('/api/v1/payments');
      mw(/** @type {any} */ (done.req), /** @type {any} */ (done.res), () => {});
      done.on.finish();
      vi.advanceTimersByTime(500);
      expect(send).not.toHaveBeenCalled();
      const late = mk('/api/v1/payments');
      mw(/** @type {any} */ (late.req), /** @type {any} */ (late.res), () => {});
      vi.advanceTimersByTime(500);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
