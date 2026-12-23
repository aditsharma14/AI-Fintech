// The public demo's in-memory API (F6) answers every documented UI operation with a body that matches the generated OpenAPI document.
import { describe, it, expect } from 'vitest';
import { createDemoApi } from '../../frontend/src/demo/api.js';
import { checkResponse } from './helpers/contract.js';
import { buildSpec } from '../src/openapi/spec.js';

const NOT_IN_THE_DEMO = new Set(['receiveGatewayWebhook']); // gateway-facing, not used by any page

/** Runs a request against the demo API and validates the response against the spec; returns the parsed body. */
function makeCaller() {
  const api = createDemoApi(Date.parse('2026-12-09T10:00:00Z'));
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} method @param {string} path @param {any} [body] @param {Record<string,string>} [query] */
  const call = async (method, path, body, query) => {
    const res = api.handle({ method, path, body, query });
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const verdict = await checkResponse(method, `http://demo.test/api/v1${path}${qs}`, {
      status: res.status,
      body: res.body,
      headers: {},
    });
    expect(verdict, `${method} ${path} -> ${res.status}`).not.toBeNull();
    expect(verdict && 'error' in verdict ? verdict.error : undefined).toBeUndefined();
    if (verdict && 'operationId' in verdict) seen.add(verdict.operationId);
    return res;
  };
  return { api, call, seen };
}

/** Orders, team, invitations and passwords: every operation, plus the rules the UI relies on. @param {(m: string, p: string, b?: any, q?: Record<string,string>) => Promise<any>} call @param {any} api */
async function teamJourney(call, api) {
  const orders = await call('GET', '/orders', undefined, { limit: '5' });
  await call('GET', `/orders/${orders.body.data[0].id}`);
  const team = await call('GET', '/team');
  const owner = team.body.data.members[0];
  expect((await call('PATCH', `/team/members/${owner.id}`, { role: 'viewer' })).status).toBe(409);
  expect((await call('DELETE', `/team/members/${owner.id}`)).status).toBe(409);
  const inv = await call('POST', '/team/invites', { email: 'dev@example.com', role: 'developer' });
  expect(inv.status).toBe(201);
  const other = await call('POST', '/team/invites', { email: 'gone@example.com', role: 'viewer' });
  await call('DELETE', `/team/invites/${other.body.data.id}`);
  await call('POST', '/auth/invites/lookup', { token: inv.body.data.token });
  expect((await call('POST', '/auth/invites/lookup', { token: 'nope' })).status).toBe(400);
  const accepted = await call('POST', '/auth/invites/accept', {
    token: inv.body.data.token,
    password: 'password-2',
  });
  expect(accepted.body.data.user.role).toBe('developer');
  expect((await call('POST', '/auth/invites/lookup', { token: inv.body.data.token })).status).toBe(
    400,
  );
  await call('PATCH', `/team/members/${accepted.body.data.user.id}`, { role: 'viewer' });
  await call('DELETE', `/team/members/${accepted.body.data.user.id}`);
  expect(api.db.members).toHaveLength(1);
  expect(
    (
      await call('POST', '/auth/password/change', {
        currentPassword: 'x',
        newPassword: 'password-3',
      })
    ).status,
  ).toBe(422);
  await call('POST', '/auth/password/change', {
    currentPassword: 'demo-password',
    newPassword: 'password-3',
  });
  const known = await call('POST', '/auth/password/forgot', { email: 'demo@aegis.example' });
  const unknown = await call('POST', '/auth/password/forgot', { email: 'nobody@example.com' });
  expect(unknown.body).toEqual(known.body);
  expect(api.db.resets).toHaveLength(1);
  const token = api.db.resets[0];
  await call('POST', '/auth/password/reset', { token, password: 'password-4' });
  expect(
    (await call('POST', '/auth/password/reset', { token, password: 'password-5' })).status,
  ).toBe(400);
}

describe('demo API conforms to the OpenAPI document', () => {
  it('serves a full journey with spec-valid responses and covers every UI operation', async () => {
    const { api, call, seen } = makeCaller();
    await call('POST', '/auth/register', {
      merchantName: 'x',
      email: 'a@b.co',
      password: 'password-1',
    });
    await call('POST', '/auth/login', { email: 'a@b.co', password: 'password-1' });
    await call('POST', '/auth/refresh');
    await call('GET', '/health');
    await call('GET', '/ready');

    const list = await call('GET', '/payments', undefined, { limit: '5' });
    expect(list.body.data).toHaveLength(5);
    expect(list.body.meta.nextCursor).not.toBeNull();
    const next = await call('GET', '/payments', undefined, {
      limit: '5',
      cursor: list.body.meta.nextCursor,
    });
    expect(next.body.data[0].id).not.toBe(list.body.data[0].id);
    await call('GET', '/payments', undefined, { status: 'captured', limit: '20' });
    const captured = api.db.payments.find((/** @type {any} */ p) => p.status === 'captured');
    await call('GET', `/payments/${captured.id}`);

    const order = await call('POST', '/orders', { amount: 12345, receipt: 'r1' });
    const pay = await call('POST', `/orders/${order.body.data.id}/payments`, {
      gateway: 'swiftpay',
    });
    expect(pay.body.data.status).toBe('pending');
    const refund = await call('POST', `/payments/${captured.id}/refunds`, {
      amount: 100,
      reason: 'test',
    });
    expect(refund.body.data.status).toBe('pending');
    expect(
      (await call('POST', `/payments/${captured.id}/refunds`, { amount: 99999999 })).status,
    ).toBe(422);

    const disputes = await call('GET', '/disputes', undefined, { limit: '20' });
    expect(disputes.body.data.length).toBeGreaterThanOrEqual(3);
    expect(disputes.body.meta.totalHeld).toBe(20000);
    await call('GET', `/disputes/${disputes.body.data[0].id}`);

    const bal = await call('GET', '/ledger/balances');
    expect(bal.body.data.balanced).toBe(true);
    await call('GET', '/ledger/entries', undefined, { limit: '20' });

    await call('GET', '/api-keys');
    const key = await call('POST', '/api-keys', { name: 'k' });
    const rotated = await call('POST', `/api-keys/${key.body.data.id}/rotate`, {
      overlapSeconds: 60,
    });
    expect(rotated.body.data.replaces).toBe(key.body.data.id);
    await call('DELETE', `/api-keys/${key.body.data.id}`);
    const trail = await call('GET', '/audit-log', undefined, { limit: '20' });
    expect(trail.body.data.map((/** @type {any} */ e) => e.action)).toEqual([
      'api_key.revoke',
      'api_key.rotate',
      'api_key.create',
    ]);
    await teamJourney(call, api);
    await call('GET', '/webhook-endpoint');
    await call('PUT', '/webhook-endpoint', { url: 'https://example.com/h', rotateSecret: true });
    await call('GET', '/webhook-deliveries', undefined, { limit: '20' });
    const dead = api.db.deliveries.find((/** @type {any} */ d) => d.status === 'dead');
    await call('GET', `/webhook-deliveries/${dead.id}`);

    const ex = await call('GET', '/reconciliation/exceptions', undefined, { status: 'open' });
    expect(ex.body.data.length).toBeGreaterThan(0);
    await call('POST', `/reconciliation/exceptions/${ex.body.data[0].id}/resolve`, {
      note: 'checked',
    });

    const inv = await call('POST', '/investigations', {
      subjectType: 'payment',
      subjectId: dead.paymentId,
    });
    expect(inv.body.data.rootCause).toBe('merchant_endpoint_failing');
    await call('GET', '/investigations');
    await call('POST', `/investigations/${inv.body.data.id}/decision`, { decision: 'approved' });

    const pack = await call('POST', '/evidence-packs', {
      paymentId: captured.id,
      reason: 'general',
    });
    expect(pack.body.data.claims.length).toBeGreaterThan(0);
    await call('GET', `/evidence-packs/${pack.body.data.id}`);
    await call('PATCH', `/evidence-packs/${pack.body.data.id}`, {
      claims: [{ text: 'Edited.', cites: [captured.id] }],
    });
    expect(
      (
        await call('PATCH', `/evidence-packs/${pack.body.data.id}`, {
          claims: [{ text: 'x', cites: ['f'.repeat(24)] }],
        })
      ).status,
    ).toBe(400);
    const exported = await call('POST', `/evidence-packs/${pack.body.data.id}/export`);
    expect(exported.body.data.markdown).toContain('Edited. [');

    const known = await call('POST', '/copilot/ask', { question: 'why is my refund stuck?' });
    expect(known.body.data.sentences[0].cites[0]).toBe('runbook#stuck-refunds');
    expect(
      (await call('POST', '/copilot/ask', { question: 'who is on call?' })).body.data.answerable,
    ).toBe(false);
    await call('POST', `/webhook-deliveries/${dead.id}/redeliver`);
    await call('POST', '/auth/logout');

    const documented = Object.values(buildSpec().paths).flatMap((p) =>
      Object.values(p).map((o) => /** @type {any} */ (o).operationId),
    );
    const missing = documented.filter((id) => !seen.has(id) && !NOT_IN_THE_DEMO.has(id));
    expect(missing).toEqual([]);
  });

  it('seed postings keep the ledger balanced and payments consistent', () => {
    const { db } = createDemoApi(Date.parse('2026-12-09T10:00:00Z'));
    for (const e of db.entries) {
      const sum = (/** @type {string} */ side) =>
        e.lines
          .filter((/** @type {any} */ l) => l.side === side)
          .reduce((/** @type {number} */ t, /** @type {any} */ l) => t + l.amount, 0);
      expect(sum('debit')).toBe(sum('credit'));
    }
    for (const p of db.payments) expect(p.refundedAmount).toBeLessThanOrEqual(p.amount);
  });
});
