// Q4: API key scopes and rotation (with an overlap window), webhook secret rotation, and the admin audit log.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { pendingPayment } from './helpers/webhooks.js';
import { ApiKey } from '../src/models/apiKey.js';
import { AuditEntry } from '../src/models/auditEntry.js';
import { WebhookEndpoint } from '../src/models/webhookEndpoint.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { verifySignature, SIGNATURE_HEADER } from '../src/lib/webhookSignature.js';

const audit = vi.hoisted(() => ({ failing: false }));
vi.mock('../src/repositories/auditRepo.js', async (importOriginal) => {
  const real = /** @type {any} */ (await importOriginal());
  return {
    ...real,
    add: (/** @type {unknown[]} */ ...args) => {
      if (audit.failing) throw new Error('audit store unavailable');
      return real.add(...args);
    },
  };
});

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
const asKey = (/** @type {string} */ k) => ({ 'x-api-key': k });

/** @param {string} token @param {object} body */
const createKey = (token, body) =>
  request(app).post('/api/v1/api-keys').set(bearer(token)).send(body);

describe('API key scopes', () => {
  it('a read-only key can read payments but cannot create orders', async () => {
    const m = await registerMerchant(app);
    const k = await createKey(m.token, { name: 'reader', scopes: ['payments:read'] });
    expect(k.status).toBe(201);
    expect(k.body.data.scopes).toEqual(['payments:read']);
    const read = await request(app).get('/api/v1/payments').set(asKey(k.body.data.secret));
    expect(read.status).toBe(200);
    const write = await request(app)
      .post('/api/v1/orders')
      .set(asKey(k.body.data.secret))
      .set('Idempotency-Key', 'scope-1')
      .send({ amount: 1000 });
    expect(write.status).toBe(403);
  });

  it('without scopes a key gets the default developer set, which still excludes key management', async () => {
    const m = await registerMerchant(app);
    const k = await createKey(m.token, { name: 'default' });
    expect(k.body.data.scopes).toContain('payments:create');
    expect(k.body.data.scopes).not.toContain('apikeys:manage');
    const order = await request(app)
      .post('/api/v1/orders')
      .set(asKey(k.body.data.secret))
      .set('Idempotency-Key', 'scope-2')
      .send({ amount: 1000 });
    expect(order.status).toBe(201);
    const manage = await request(app).get('/api/v1/api-keys').set(asKey(k.body.data.secret));
    expect(manage.status).toBe(200); // apikeys:read is part of the default set
    const create = await request(app)
      .post('/api/v1/api-keys')
      .set(asKey(k.body.data.secret))
      .send({ name: 'escalate' });
    expect(create.status).toBe(403);
  });

  it('refuses scopes that do not exist or that would let a key manage keys', async () => {
    const m = await registerMerchant(app);
    expect((await createKey(m.token, { name: 'x', scopes: ['payments:everything'] })).status).toBe(
      400,
    );
    expect((await createKey(m.token, { name: 'x', scopes: ['apikeys:manage'] })).status).toBe(400);
    expect((await createKey(m.token, { name: 'x', scopes: [] })).status).toBe(400);
  });
});

describe('API key rotation with an overlap window', () => {
  it('the old key keeps working during the overlap, the new key works at once, and the old key stops after it', async () => {
    const m = await registerMerchant(app);
    const old = await createKey(m.token, { name: 'ci', scopes: ['payments:read'] });
    const rotated = await request(app)
      .post(`/api/v1/api-keys/${old.body.data.id}/rotate`)
      .set(bearer(m.token))
      .send({ overlapSeconds: 3600 });
    expect(rotated.status).toBe(201);
    expect(rotated.body.data.scopes).toEqual(['payments:read']);
    expect(rotated.body.data.secret).not.toBe(old.body.data.secret);
    expect(rotated.body.data.replaces).toBe(old.body.data.id);

    const get = (/** @type {string} */ k) =>
      request(app)
        .get('/api/v1/payments')
        .set(asKey(k))
        .then((r) => r.status);
    expect(await get(old.body.data.secret)).toBe(200);
    expect(await get(rotated.body.data.secret)).toBe(200);

    await ApiKey.updateOne(
      { _id: old.body.data.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    expect(await get(old.body.data.secret)).toBe(401);
    expect(await get(rotated.body.data.secret)).toBe(200);
  });

  it('an overlap longer than seven days is refused, and a zero overlap retires the old key at once', async () => {
    const m = await registerMerchant(app);
    const old = await createKey(m.token, { name: 'ci' });
    const url = `/api/v1/api-keys/${old.body.data.id}/rotate`;
    expect(
      (
        await request(app)
          .post(url)
          .set(bearer(m.token))
          .send({ overlapSeconds: 8 * 86400 })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).post(url).set(bearer(m.token)).send({ overlapSeconds: 0 })).status,
    ).toBe(201);
    const res = await request(app).get('/api/v1/payments').set(asKey(old.body.data.secret));
    expect(res.status).toBe(401);
  });

  it("cannot rotate another merchant's key or a revoked one", async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const key = await createKey(a.token, { name: 'a' });
    const other = await request(app)
      .post(`/api/v1/api-keys/${key.body.data.id}/rotate`)
      .set(bearer(b.token))
      .send({});
    expect(other.status).toBe(404);
    await request(app).delete(`/api/v1/api-keys/${key.body.data.id}`).set(bearer(a.token));
    const revoked = await request(app)
      .post(`/api/v1/api-keys/${key.body.data.id}/rotate`)
      .set(bearer(a.token))
      .send({});
    expect(revoked.status).toBe(404);
  });
});

describe('merchant webhook secret rotation', () => {
  async function merchantWithEndpoint() {
    const m = await registerMerchant(app);
    const set = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/hooks' });
    const payment = await pendingPayment(app, m.token, 1000);
    const event = await OutboxEvent.findOne({ merchantId: m.merchantId, aggregateId: payment.id });
    return { ...m, first: /** @type {string} */ (set.body.data.secret), eventId: event?._id };
  }

  /** @type {() => { fetchImpl: typeof fetch, headers: string[], bodies: string[] }} */
  const capture = () => {
    /** @type {string[]} */
    const headers = [];
    /** @type {string[]} */
    const bodies = [];
    const fetchImpl = /** @type {typeof fetch} */ (
      async (_u, init) => {
        const sent = /** @type {Record<string, string>} */ (init?.headers ?? {});
        headers.push(String(sent[SIGNATURE_HEADER]));
        bodies.push(String(init?.body));
        return new Response('', { status: 200 });
      }
    );
    return { fetchImpl, headers, bodies };
  };

  it('during the overlap deliveries carry a signature for the new secret and the old one', async () => {
    const m = await merchantWithEndpoint();
    const rotated = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/hooks', rotateSecret: true, overlapSeconds: 3600 });
    const next = rotated.body.data.secret;
    expect(next).not.toBe(m.first);
    const c = capture();
    await dispatchOutbox({ fetchImpl: c.fetchImpl });
    expect(c.headers[0].match(/v1=/g)).toHaveLength(2);
    expect(verifySignature(m.first, c.headers[0], c.bodies[0])).toEqual({ ok: true });
    expect(verifySignature(next, c.headers[0], c.bodies[0])).toEqual({ ok: true });
  });

  it('after the overlap only the new secret signs', async () => {
    const m = await merchantWithEndpoint();
    const rotated = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/hooks', rotateSecret: true, overlapSeconds: 3600 });
    await WebhookEndpoint.updateOne(
      { merchantId: m.merchantId },
      { $set: { previousSecretExpiresAt: new Date(Date.now() - 1000) } },
    );
    const c = capture();
    await dispatchOutbox({ fetchImpl: c.fetchImpl });
    expect(c.headers[0].match(/v1=/g)).toHaveLength(1);
    expect(verifySignature(m.first, c.headers[0], c.bodies[0]).ok).toBe(false);
    expect(verifySignature(rotated.body.data.secret, c.headers[0], c.bodies[0]).ok).toBe(true);
  });

  it('a rotation with no overlap keeps no old secret', async () => {
    const m = await merchantWithEndpoint();
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/hooks', rotateSecret: true, overlapSeconds: 0 });
    const c = capture();
    await dispatchOutbox({ fetchImpl: c.fetchImpl });
    expect(c.headers[0].match(/v1=/g)).toHaveLength(1);
  });
});

describe('admin audit log', () => {
  it('records who did what, with before and after, for key and endpoint changes', async () => {
    const m = await registerMerchant(app);
    const key = await createKey(m.token, { name: 'ci', scopes: ['payments:read'] });
    await request(app)
      .post(`/api/v1/api-keys/${key.body.data.id}/rotate`)
      .set(bearer(m.token))
      .send({ overlapSeconds: 60 });
    await request(app).delete(`/api/v1/api-keys/${key.body.data.id}`).set(bearer(m.token));
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/a' });
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/b', rotateSecret: true });

    const res = await request(app).get('/api/v1/audit-log?limit=50').set(bearer(m.token));
    expect(res.status).toBe(200);
    const actions = res.body.data.map((/** @type {{ action: string }} */ e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'api_key.create',
        'api_key.rotate',
        'api_key.revoke',
        'webhook_endpoint.set',
        'webhook_endpoint.rotate_secret',
      ]),
    );
    const rotate = res.body.data.find(
      (/** @type {{ action: string }} */ e) => e.action === 'api_key.rotate',
    );
    expect(rotate.actor).toEqual({ kind: 'user', id: expect.any(String) });
    expect(rotate.target).toEqual({ type: 'api_key', id: key.body.data.id });
    expect(rotate.before.expiresAt).toBeNull();
    expect(rotate.after.expiresAt).toEqual(expect.any(String));
    const set = res.body.data.find(
      (/** @type {{ action: string }} */ e) => e.action === 'webhook_endpoint.rotate_secret',
    );
    expect(set.before.url).toBe('http://merchant.test/a');
  });

  it('never stores or returns a secret', async () => {
    const m = await registerMerchant(app);
    const key = await createKey(m.token, { name: 'ci' });
    const hook = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(bearer(m.token))
      .send({ url: 'http://merchant.test/a' });
    const stored = JSON.stringify(await AuditEntry.find({ merchantId: m.merchantId }).lean());
    expect(stored).not.toContain(key.body.data.secret);
    expect(stored).not.toContain(hook.body.data.secret);
    expect(stored).not.toContain('keyHash');
  });

  it('is owner-only and shows a merchant only its own entries', async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    await createKey(a.token, { name: 'a-key' });
    const own = await request(app).get('/api/v1/audit-log').set(bearer(b.token));
    expect(own.body.data).toEqual([]);
    const dev = await createKey(a.token, { name: 'dev' });
    const viaKey = await request(app).get('/api/v1/audit-log').set(asKey(dev.body.data.secret));
    expect(viaKey.status).toBe(403);
    expect((await request(app).get('/api/v1/audit-log')).status).toBe(401);
  });

  it('is written in the same transaction: if the audit write fails the change is rolled back', async () => {
    const m = await registerMerchant(app);
    audit.failing = true;
    try {
      const res = await createKey(m.token, { name: 'doomed' });
      expect(res.status).toBe(500);
    } finally {
      audit.failing = false;
    }
    const list = await request(app).get('/api/v1/api-keys').set(bearer(m.token));
    expect(list.body.data.map((/** @type {{ name: string }} */ k) => k.name)).not.toContain(
      'doomed',
    );
    expect(await AuditEntry.countDocuments({ merchantId: m.merchantId })).toBe(0);
  });
});
