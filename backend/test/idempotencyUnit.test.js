// Idempotency middleware edge cases, driven through a tiny express app (kills mutants the endpoint tests miss).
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
let runs = 0;
let nextStatus = 200;

function mini(/** @type {{ required?: boolean }} */ opts = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    setPrincipal(req, /** @type {any} */ ({ merchantId: MERCHANT, role: 'owner', userId: 'u' }));
    next();
  });
  app.post('/thing', idempotent(opts), (_req, res) => {
    runs++;
    res.status(nextStatus).json({ run: runs });
  });
  app.use(errorHandler);
  return app;
}

const key = (/** @type {string} */ s) => `${s}-${Math.random().toString(36).slice(2)}`;

describe('idempotent() edge cases', () => {
  it('does not cache a 500: a retry with the same key runs the handler again', async () => {
    const app = mini();
    const k = key('five');
    nextStatus = 500;
    const first = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    expect(first.status).toBe(500);
    nextStatus = 200;
    const retry = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
  });

  it('caches a 4xx and replays it with the original status', async () => {
    const app = mini();
    const k = key('four');
    nextStatus = 422;
    const first = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    const replay = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    expect([first.status, replay.status]).toEqual([422, 422]);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
  });

  it('accepts a 200-character key and rejects 201 characters', async () => {
    const app = mini();
    nextStatus = 200;
    const ok = await request(app).post('/thing').set('Idempotency-Key', 'k'.repeat(200)).send({});
    const tooLong = await request(app)
      .post('/thing')
      .set('Idempotency-Key', 'k'.repeat(201))
      .send({});
    expect(ok.status).toBe(200);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('a failure to persist the outcome reaches the error handler instead of hanging', async () => {
    const app = mini();
    nextStatus = 200;
    vi.spyOn(repo, 'complete').mockRejectedValue(new Error('db down'));
    const res = await request(app).post('/thing').set('Idempotency-Key', key('persist')).send({});
    expect(res.status).toBe(500);
  });

  it('an error that is not a duplicate key from begin() is not treated as a replay', async () => {
    const app = mini();
    vi.spyOn(repo, 'begin').mockRejectedValue(new Error('db down'));
    const res = await request(app).post('/thing').set('Idempotency-Key', key('begin')).send({});
    expect(res.status).toBe(500);
  });

  it('a duplicate whose record vanished is a retryable conflict, not a crash', async () => {
    const app = mini();
    const k = key('vanished');
    nextStatus = 200;
    await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    vi.spyOn(repo, 'find').mockResolvedValue(null);
    const res = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
  });

  it('the same key on a different body is refused and the stored record is untouched', async () => {
    const app = mini();
    const k = key('reuse');
    nextStatus = 200;
    await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 1 });
    const res = await request(app).post('/thing').set('Idempotency-Key', k).send({ a: 2 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await IdempotencyKey.countDocuments({ key: k })).toBe(1);
  });
});
