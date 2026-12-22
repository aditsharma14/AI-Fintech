// Every validated route refuses operator objects ($ne, $in, $gt, $where) in each field it declares, and malformed ids are 4xx (Phase 3).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { listRoutes } from './helpers/routeWalker.js';

/** @type {import('express').Express} */
let app;
/** @type {string} */
let token;
beforeAll(async () => {
  ({ app } = await startTestApp());
  token = (await registerMerchant(app)).token;
});
afterAll(stopTestApp);

const routes = () => listRoutes(createApp());
const ANY_ID = '0123456789abcdef01234567';
const fill = (/** @type {string} */ path, id = ANY_ID) =>
  path.replace(':gateway', 'swiftpay').replace(':id', id);
const OPERATORS = [{ $ne: null }, { $in: ['x'] }, { $gt: '' }, { $where: 'sleep(1000)' }];

/** @param {string} method @param {string} url */
const call = (method, url) =>
  /** @type {import('supertest').Test} */ (
    /** @type {any} */ (request(app))[method.toLowerCase()](url)
  )
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', `inj-${Math.random()}`);

describe('operator objects in declared body fields are 400', () => {
  const targets = routes().flatMap((r) =>
    r.policies
      .filter((p) => p.kind === 'validate' && p.part === 'body')
      .flatMap((p) => /** @type {string[]} */ (p.keys).map((key) => ({ r, key }))),
  );
  it('finds body fields to attack', () => expect(targets.length).toBeGreaterThan(10));
  // Public auth routes are attacked too: they take the same shape of input.
  it.each(targets.map((t) => [`${t.r.method} ${t.r.path} .${t.key}`, t]))('%s', async (_n, t) => {
    const { r, key } = /** @type {(typeof targets)[number]} */ (t);
    for (const op of OPERATORS) {
      const res = await call(r.method, fill(r.path)).send({ [key]: op });
      expect(res.status, JSON.stringify(op)).toBe(400);
    }
  });
});

describe('operator objects in declared query fields are 400', () => {
  const targets = routes().flatMap((r) =>
    r.policies
      .filter((p) => p.kind === 'validate' && p.part === 'query')
      .flatMap((p) => /** @type {string[]} */ (p.keys).map((key) => ({ r, key }))),
  );
  it.each(targets.map((t) => [`${t.r.method} ${t.r.path} ?${t.key}`, t]))('%s', async (_n, t) => {
    const { r, key } = /** @type {(typeof targets)[number]} */ (t);
    for (const q of [`${key}[$ne]=x`, `${key}[$in][]=x`, `${key}[$where]=1`]) {
      const res = await call(r.method, `${fill(r.path)}?${q}`);
      expect(res.status, q).toBe(400);
    }
  });
});

describe('malformed ids never reach a 5xx', () => {
  const withId = routes().filter(
    (r) => r.path.includes(':id') && r.policies.some((p) => p.kind === 'auth'),
  );
  const BAD = ['not-an-object-id', '%7B%22%24ne%22%3A1%7D', 'x'.repeat(300), '0'.repeat(23)];
  it.each(withId.map((r) => [`${r.method} ${r.path}`, r]))('%s', async (_n, r) => {
    const route = /** @type {(typeof withId)[number]} */ (r);
    for (const id of BAD) {
      const body = route.method === 'GET' || route.method === 'DELETE' ? undefined : {};
      const res = await call(route.method, fill(route.path, id)).send(body);
      expect(res.status, `${route.method} ${id.slice(0, 20)}`).toBeLessThan(500);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });
});
