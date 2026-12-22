// Role and API-key scope matrix: for every authenticated route, each role and each single-scope key is allowed exactly when the permission says so.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { listRoutes } from './helpers/routeWalker.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/user.js';
import { PERMISSIONS, KEY_SCOPES, can } from '../src/lib/permissions.js';

/** @type {import('express').Express} */
let app;
/** @type {Record<string, string>} */
const roleToken = {};
/** @type {Record<string, string>} */
const scopeKey = {};
beforeAll(async () => {
  ({ app } = await startTestApp());
  const owner = await registerMerchant(app);
  roleToken.owner = owner.token;
  for (const role of /** @type {const} */ (['developer', 'viewer'])) {
    const email = `${role}-${Date.now()}@example.com`;
    await User.create({
      merchantId: owner.merchantId,
      email,
      passwordHash: await bcrypt.hash('correct-horse-1', 4),
      role,
    });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'correct-horse-1' });
    roleToken[role] = login.body.data.accessToken;
  }
  for (const scope of KEY_SCOPES) {
    const made = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: scope, scopes: [scope] });
    scopeKey[scope] = made.body.data.secret;
  }
});
afterAll(stopTestApp);

// The SSE stream stays open when allowed; its permission is exercised in paymentStream.test.js.
const SKIP = new Set(['GET /api/v1/payments/stream']);
const routes = listRoutes(createApp()).filter(
  (r) => r.policies.some((p) => p.kind === 'auth') && !SKIP.has(`${r.method} ${r.path}`),
);
const permissionOf = (/** @type {(typeof routes)[number]} */ r) =>
  /** @type {string} */ (r.policies.find((p) => p.kind === 'permission')?.permission);

/** @param {(typeof routes)[number]} r @param {Record<string, string>} headers */
const hit = (r, headers) => {
  const http = /** @type {any} */ (request(app));
  return http[r.method.toLowerCase()](r.path.replace(':id', '0123456789abcdef01234567'))
    .set(headers)
    .set('Idempotency-Key', `pm-${Math.random()}`)
    .send(r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
};

describe('the permission table is the one the routes use', () => {
  it('every route permission exists in PERMISSIONS', () => {
    for (const r of routes)
      expect(Object.keys(PERMISSIONS), permissionOf(r)).toContain(permissionOf(r));
  });
});

describe.each(['owner', 'developer', 'viewer'])('role %s', (role) => {
  it.each(routes.map((r) => [`${r.method} ${r.path}`, r]))('%s', async (_n, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    const res = await hit(route, { Authorization: `Bearer ${roleToken[role]}` });
    const allowed = can(/** @type {'owner'} */ (role), permissionOf(route));
    if (allowed) expect(res.status, 'allowed').not.toBe(403);
    else expect(res.status, 'denied').toBe(403);
    expect(res.status).not.toBe(401);
  });
});

describe.each(KEY_SCOPES)('API key limited to %s', (scope) => {
  it.each(routes.map((r) => [`${r.method} ${r.path}`, r]))('%s', async (_n, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    const res = await hit(route, { 'x-api-key': scopeKey[scope] });
    // A key is a developer limited to its scopes: never more than either allows.
    const allowed = permissionOf(route) === scope && can('developer', permissionOf(route));
    if (allowed) expect(res.status, 'allowed').not.toBe(403);
    else expect(res.status, 'denied').toBe(403);
  });
});

describe('a key can never manage keys or read the audit log', () => {
  it('no creatable scope grants apikeys:manage or audit:read', () => {
    expect(KEY_SCOPES).not.toContain('apikeys:manage');
    expect(KEY_SCOPES).not.toContain('audit:read');
  });
});
