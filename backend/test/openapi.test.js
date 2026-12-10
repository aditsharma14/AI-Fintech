// OpenAPI (B3): the document covers every route, every operation answers as documented, and the docs are served.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { readdirSync, readFileSync } from 'node:fs';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { pendingPayment, postWebhook, capturedEvent } from './helpers/webhooks.js';
import { OPERATIONS, buildSpec } from '../src/openapi/spec.js';
import { checkResponse } from './helpers/contract.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('the document', () => {
  it('is OpenAPI 3.1 with unique operation ids and a response for every operation', () => {
    const spec = buildSpec();
    expect(spec.openapi).toBe('3.1.0');
    const ids = OPERATIONS.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const op of OPERATIONS) {
      const doc = /** @type {any} */ (spec.paths)[op.path][op.method];
      expect(Object.keys(doc.responses)).toContain(String(op.status ?? 200));
    }
  });

  it('documents every route declared in src/routes (metrics is Prometheus text, docs serves the document itself and paymentStream is text/event-stream, so none of them is in the JSON API)', () => {
    const dir = new URL('../src/routes/', import.meta.url);
    let declared = 0;
    for (const f of readdirSync(dir).filter(
      (f) => f.endsWith('.js') && f !== 'metrics.js' && f !== 'docs.js' && f !== 'paymentStream.js',
    )) {
      declared += (
        readFileSync(new URL(f, dir), 'utf8').match(
          /\b\w*[rR]outer\.(get|post|put|patch|delete)\(/g,
        ) ?? []
      ).length;
    }
    expect(OPERATIONS).toHaveLength(declared);
  });
});

describe('every operation answers as documented', () => {
  it('validates a successful response of each operation against the document', async () => {
    const m = await registerMerchant(app);
    const A = { Authorization: `Bearer ${m.token}` };
    const p = await pendingPayment(app, m.token, 50000);
    expect((await postWebhook(app, 'swiftpay', capturedEvent(p))).status).toBe(200);
    const key = await request(app).post('/api/v1/api-keys').set(A).send({ name: 'k' }).expect(201);
    await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(A)
      .send({ url: 'https://example.com/hook' })
      .expect(200);
    const delivery = (await request(app).get('/api/v1/webhook-deliveries').set(A)).body.data[0];

    /** @type {Record<string, [string, string, object?, Record<string, string>?]>} */
    const calls = {
      getHealth: ['get', '/health'],
      listApiKeys: ['get', '/api-keys'],
      listOrders: ['get', '/orders'],
      getOrder: ['get', `/orders/${p.orderId}`],
      listPayments: ['get', '/payments'],
      getPayment: ['get', `/payments/${p.id}`],
      createRefund: [
        'post',
        `/payments/${p.id}/refunds`,
        { amount: 1000 },
        { 'Idempotency-Key': 'oa-1' },
      ],
      getBalances: ['get', '/ledger/balances'],
      listLedgerEntries: ['get', '/ledger/entries'],
      getWebhookEndpoint: ['get', '/webhook-endpoint'],
      listDeliveries: ['get', '/webhook-deliveries'],
      getDelivery: ['get', `/webhook-deliveries/${delivery.id}`],
      listReconExceptions: ['get', '/reconciliation/exceptions'],
      createOrder: ['post', '/orders', { amount: 1000 }],
      createPayment: [
        'post',
        `/orders/${(await request(app).post('/api/v1/orders').set(A).send({ amount: 7000 })).body.data.id}/payments`,
        { gateway: 'swiftpay' },
      ],
      setWebhookEndpoint: ['put', '/webhook-endpoint', { url: 'https://example.com/hook2' }],
      revokeApiKey: ['delete', `/api-keys/${key.body.data.id}`],
    };
    for (const [id, [method, path, body, headers]] of Object.entries(calls)) {
      const op = OPERATIONS.find((o) => o.id === id);
      let req = /** @type {any} */ (request(app))[method](`/api/v1${path}`).set(A);
      for (const [k, v] of Object.entries(headers ?? {})) req = req.set(k, v);
      const res = await (body ? req.send(body) : req);
      expect(res.status, `${id} status`).toBe(op?.status ?? 200);
      const verdict = await checkResponse(method, res.request.url, res);
      expect(verdict, `${id} contract`).toMatchObject({ operationId: id });
    }
  });
});

describe('docs are served', () => {
  const nonceOf = (/** @type {string} */ csp) => /script-src 'nonce-([^']+)'/.exec(csp)?.[1];

  it('serves the document as JSON and a human-readable page', async () => {
    const json = await request(app).get('/api/v1/openapi.json').expect(200);
    expect(json.body.openapi).toBe('3.1.0');
    const page = await request(app).get('/api/v1/docs').expect(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.text).toContain('createRefund');
  });

  it('uses a per-request nonce for its inline script and style, and no unsafe-inline', async () => {
    const one = await request(app).get('/api/v1/docs').expect(200);
    const two = await request(app).get('/api/v1/docs').expect(200);
    const csp = one.headers['content-security-policy'];
    const nonce = nonceOf(csp);
    expect(nonce).toMatch(/^[A-Za-z0-9+/=_-]{16,}$/);
    expect(nonce).not.toBe(nonceOf(two.headers['content-security-policy']));
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    // Every inline script and style carries this request's nonce; nothing is inline without one, and no style attributes.
    const tags = one.text.match(/<(script|style)\b[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const tag of tags) expect(tag).toContain(`nonce="${nonce}"`);
    expect(one.text).not.toMatch(/\sstyle=|\son\w+=/);
  });

  it('the nonce is never reused in the page body of another request', async () => {
    const one = await request(app).get('/api/v1/docs');
    const two = await request(app).get('/api/v1/docs');
    const nonce = nonceOf(one.headers['content-security-policy']);
    expect(two.text).not.toContain(String(nonce));
  });
});
