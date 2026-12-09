// Merchant webhook endpoints: internal targets are refused at save time and at delivery time when private URLs are not allowed.
import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { WebhookEndpoint } from '../src/models/webhookEndpoint.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { safeFetch } from '../src/lib/ssrf.js';

/** @type {import('express').Express} */
let app;
/** @type {import('express').Express} */
let strictApp;
beforeAll(async () => {
  ({ app } = await startTestApp());
  strictApp = createApp(
    loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', ALLOW_PRIVATE_WEBHOOK_URLS: 'false' }),
    {
      gatewayClient: fakeGateway(),
    },
  );
});
afterAll(stopTestApp);

describe('endpoint save time (private URLs disallowed)', () => {
  it.each([
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://2130706433/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://169.254.169.254/latest',
    'https://10.0.0.5/hook',
    'http://example.com/hook',
  ])('rejects %s', async (url) => {
    const { token } = await registerMerchant(app);
    const res = await request(strictApp)
      .put('/api/v1/webhook-endpoint')
      .set({ Authorization: `Bearer ${token}` })
      .send({ url });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_URL');
  });
});

describe('delivery time', () => {
  it('never reaches a loopback server even if a bad endpoint is already stored', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.end('ok');
    });
    await new Promise((r) => server.listen(0, () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      const { merchantId } = await registerMerchant(app);
      await WebhookEndpoint.create({
        merchantId,
        url: `http://localhost:${port}/hook`,
        secret: 'whsec_x',
      });
      await OutboxEvent.create({
        merchantId,
        type: 'payment.captured',
        aggregateId: 'p1',
        payload: { n: 1 },
        status: 'pending',
        nextAttemptAt: new Date(0),
      });
      const summary = await dispatchOutbox({ fetchImpl: safeFetch });
      expect(summary.delivered).toBe(0);
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  });
});
