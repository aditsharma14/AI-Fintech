// Route-walking policy test (Phase 3): every route is authenticated (or public with a stated reason), authorised, validated
// strictly, rate limited, and every write carries an Idempotency-Key. A new route that skips a rule fails here.
import { describe, it, expect } from 'vitest';
import { createApp } from '../src/app.js';
import { listRoutes } from './helpers/routeWalker.js';

const routes = listRoutes(createApp());
const key = (/** @type {{ method: string, path: string }} */ r) => `${r.method} ${r.path}`;
const has = (/** @type {{ policies: Array<{ kind: string }> }} */ r, /** @type {string} */ kind) =>
  r.policies.some((p) => p.kind === kind);

/** Routes with no authenticate(): each needs a reason. */
const PUBLIC = /** @type {Record<string, string>} */ ({
  'GET /api/v1/health':
    'liveness probe; must answer without credentials and without touching a limiter',
  'GET /api/v1/ready': 'readiness probe for the orchestrator',
  'GET /api/v1/docs': 'API documentation page',
  'GET /api/v1/openapi.json': 'public API contract',
  'GET /metrics': 'Prometheus scrape; protected by METRICS_TOKEN when set',
  'POST /api/v1/webhooks/:gateway':
    'authenticated by HMAC signature, not by a principal; has its own flood limiter',
  'POST /api/v1/auth/register': 'creates the principal',
  'POST /api/v1/auth/login': 'creates the session',
  'POST /api/v1/auth/refresh': 'authenticated by the refresh cookie',
  'POST /api/v1/auth/logout': 'authenticated by the refresh cookie',
  'POST /api/v1/auth/password/forgot':
    'the person has forgotten the password; same answer for every address, rate limited',
  'POST /api/v1/auth/password/reset': 'authenticated by the single-use reset token in the body',
  'POST /api/v1/auth/invites/lookup':
    'authenticated by the single-use invitation token in the body',
  'POST /api/v1/auth/invites/accept':
    'authenticated by the single-use invitation token in the body',
});

describe('route inventory', () => {
  it('finds the routes (guards against the walker silently seeing none)', () => {
    expect(routes.length).toBeGreaterThan(30);
    expect(routes.some((r) => key(r) === 'POST /api/v1/payments/:id/refunds')).toBe(true);
  });
});

describe('every route has an authentication story', () => {
  it.each(routes.map((r) => [key(r), r]))('%s', (_name, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    if (has(route, 'auth')) return;
    expect(
      PUBLIC[key(route)],
      `${key(route)} has no authenticate() and no stated reason`,
    ).toBeTruthy();
  });
});

describe('every authenticated route has a role or scope, a rate limit', () => {
  const authed = routes.filter((r) => has(r, 'auth'));
  it.each(authed.map((r) => [key(r), r]))('%s', (_name, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    expect(has(route, 'permission'), 'requirePermission(...)').toBe(true);
    expect(has(route, 'rateLimit'), 'a rate limit').toBe(true);
  });
});

describe('every public route that takes input is rate limited or has a reason', () => {
  const NO_LIMIT = new Set([
    'GET /api/v1/health',
    'GET /api/v1/ready',
    'GET /api/v1/docs',
    'GET /api/v1/openapi.json',
    'GET /metrics',
  ]);
  const open = routes.filter((r) => !has(r, 'auth'));
  it.each(open.map((r) => [key(r), r]))('%s', (_name, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    if (NO_LIMIT.has(key(route))) return;
    expect(has(route, 'rateLimit'), 'a rate limit').toBe(true);
  });
});

describe('every write is validated strictly and idempotent', () => {
  const writes = routes.filter((r) => r.method !== 'GET' && has(r, 'auth'));
  /** Writes that take no body and change nothing money-related are listed with a reason. */
  const NO_IDEMPOTENCY = /** @type {Record<string, string>} */ ({});
  /** Writes that act on an id only and take no body. */
  const NO_BODY = /** @type {Record<string, string>} */ ({
    'DELETE /api/v1/api-keys/:id': 'revokes the key named in the path; no other input',
    'POST /api/v1/webhook-deliveries/:id/redeliver': 'acts on the delivery named in the path',
    'POST /api/v1/evidence-packs/:id/export': 'acts on the pack named in the path',
    'DELETE /api/v1/team/invites/:id': 'revokes the invitation named in the path; no other input',
    'DELETE /api/v1/team/members/:id': 'removes the member named in the path; no other input',
  });
  it.each(writes.map((r) => [key(r), r]))('%s', (_name, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    expect(has(route, 'idempotency') || key(route) in NO_IDEMPOTENCY, 'Idempotency-Key').toBe(true);
    if (key(route) in NO_BODY) return;
    const body = route.policies.filter((p) => p.kind === 'validate' && p.part === 'body');
    expect(body.length, 'a body schema').toBeGreaterThan(0);
    expect(
      body.every((p) => p.strict === true),
      'a strict body schema (unknown keys rejected)',
    ).toBe(true);
  });
});
