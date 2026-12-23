// Pins the idempotency middleware's exact messages, policy tag and replay handling of non-object bodies.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { idempotent } from '../src/middleware/idempotency.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { setPrincipal } from '../src/lib/requestContext.js';
import * as repo from '../src/repositories/idempotencyRepo.js';
import { IdempotencyKey } from '../src/models/idempotencyKey.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

const MERCHANT = '64b64b64b64b64b64b64b64b';
const key = (/** @type {string} */ s) => `${s}-${Math.random().toString(36).slice(2)}`;

/** @param {{ required?: boolean, secret?: boolean }} opts @param {unknown} reply */
function mini(opts, reply = { ok: true }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    setPrincipal(req, /** @type {any} */ ({ merchantId: MERCHANT, role: 'owner', userId: 'u' }));
    next();
  });
  app.post('/thing', idempotent(opts), (_req, res) => {
    res.json(reply);
  });
  app.use(errorHandler);
  return app;
}
const post = (/** @type {express.Express} */ app, /** @type {string | null} */ k) => {
  const r = request(app).post('/thing');
  return (k ? r.set('Idempotency-Key', k) : r).send({ a: 1 });
};

describe('idempotent() policy tag', () => {
  it('records whether the key is required and whether the response carries a secret', () => {
    const tagOf = (/** @type {object} */ o) => /** @type {any} */ (idempotent(o)).policies;
    expect(tagOf({})).toEqual([{ kind: 'idempotency', required: false, secret: false }]);
    expect(tagOf({ required: true })).toEqual([
      { kind: 'idempotency', required: true, secret: false },
    ]);
    expect(tagOf({ secret: true })).toEqual([
      { kind: 'idempotency', required: false, secret: true },
    ]);
  });
});

describe('idempotent() messages', () => {
  it('names the missing header, the over-long key and the reused key', async () => {
    const required = await post(mini({ required: true }), null);
    expect(required.status).toBe(400);
    expect(required.body.error).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Idempotency-Key header is required',
    });
    const long = await post(mini({}), 'k'.repeat(201));
    expect(long.body.error).toMatchObject({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'Idempotency-Key too long',
    });
    expect((await post(mini({}), 'k'.repeat(200))).status).toBe(200); // 200 is the largest allowed

    const app = mini({});
    const k = key('reuse');
    await post(app, k);
    const reused = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 2 });
    expect(reused.status).toBe(422);
    expect(reused.body.error).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      message: 'Idempotency-Key was already used with a different request',
    });
  });

  it('says so while the first request is still running', async () => {
    const app = mini({});
    const k = key('busy');
    await IdempotencyKey.create({
      merchantId: MERCHANT,
      key: k,
      state: 'in_progress',
      requestHash: 'x',
      lockedUntil: new Date(Date.now() + 60000),
      lockToken: 'held',
    });
    vi.spyOn(repo, 'find').mockResolvedValueOnce(null); // the other request released the key between our two reads
    const released = await post(app, k);
    expect(released.status).toBe(409);
    expect(released.body.error).toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
      message: 'Idempotency key is being released, retry',
    });
  });

  it('refuses to replay a request whose secret was never stored, with the exact explanation', async () => {
    const app = mini({ secret: true }, { secret: 'shown-once' });
    const k = key('secret');
    expect((await post(app, k)).status).toBe(200);
    const stored = await IdempotencyKey.findOne({ merchantId: MERCHANT, key: k }).lean();
    expect(stored?.responseBody).toEqual({ secretNotStored: true });
    const replay = await post(app, k);
    expect(replay.status).toBe(409);
    expect(replay.body.error).toMatchObject({
      code: 'IDEMPOTENT_REPLAY_SECRET_NOT_STORED',
      message:
        'This request already succeeded; its secret was shown once and is not stored. Rotate to get a new one.',
    });
  });
});

describe('replaying bodies that are not plain objects', () => {
  it.each([
    ['a string', 'plain text'],
    ['null', null],
    ['a number', 42],
    ['an array', [1, 2]],
    ['an object that merely mentions the word', { secretNotStored: false }],
  ])('replays %s unchanged', async (_name, body) => {
    const app = mini({}, body);
    const k = key('shape');
    const first = await post(app, k);
    const replay = await post(app, k);
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
  });
});
