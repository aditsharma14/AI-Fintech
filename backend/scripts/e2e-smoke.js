// End-to-end smoke test over real HTTP: API + mock gateway + signed webhook + refund + outbox, no fakes.
import assert from 'node:assert/strict';
import net from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { createMockGateways } from '../mockgw/app.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { WebhookEndpoint } from '../src/models/webhookEndpoint.js';

/** Asks the OS for a free port so the API and gateway can each be told the other's address up front. */
const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
      probe.close(() => resolve(port));
    });
  });
/** @param {import('express').Express} app @param {number} port */
const listen = (app, port) =>
  new Promise((resolve) => {
    const server = app.listen(port, () => resolve(server));
  });

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await connectDb(mongo.getUri(), 'e2e', { applyValidator: true });

const apiPort = await freePort();
const gwPort = await freePort();
const GW = `http://127.0.0.1:${gwPort}`;
const API = `http://127.0.0.1:${apiPort}/api/v1`;
const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4', MOCKGW_URL: GW });
const apiServer = await listen(createApp(config), apiPort);
const gw3 = createMockGateways({
  apiUrl: `http://127.0.0.1:${apiPort}`,
  publicUrl: GW,
  random: () => 0.5,
});
const gwServer3 = await listen(gw3.app, gwPort);

/** @param {string} path @param {RequestInit} [init] */
async function call(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
  return { status: res.status, body: await res.json() };
}

try {
  const reg = await call('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      merchantName: 'Smoke Co',
      email: 'smoke@example.com',
      password: 'correct-horse-1',
    }),
  });
  assert.equal(reg.status, 201);
  const auth = { authorization: `Bearer ${reg.body.data.accessToken}` };

  const order = await call('/orders', {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': 'o1' },
    body: JSON.stringify({ amount: 49900 }),
  });
  const pay = await call(`/orders/${order.body.data.id}/payments`, {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': 'p1' },
    body: JSON.stringify({ gateway: 'swiftpay' }),
  });
  assert.equal(pay.body.data.status, 'pending');
  console.log(
    'payment pending, checkout:',
    pay.body.data.checkoutUrl.replace(/\/swiftpay_.*/, '/…'),
  );

  const checkoutPath = new URL(pay.body.data.checkoutUrl.replace(/^http:\/\/[^/]+/, GW)).pathname;
  await fetch(`${GW}${checkoutPath}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'action=pay',
    redirect: 'manual',
  });
  await gw3.drain();

  const captured = await call(`/payments/${pay.body.data.id}`, { headers: auth });
  assert.equal(
    captured.body.data.status,
    'captured',
    'signed webhook from the real mock gateway must capture the payment',
  );
  assert.equal(captured.body.data.ledgerEntries.length, 2);
  console.log(
    'captured via signed webhook; ledger entries:',
    captured.body.data.ledgerEntries.length,
  );

  const refund = await call(`/payments/${pay.body.data.id}/refunds`, {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': 'r1' },
    body: JSON.stringify({ amount: 10000 }),
  });
  assert.equal(refund.status, 202);
  await gw3.drain();
  const after = await call(`/payments/${pay.body.data.id}`, { headers: auth });
  assert.equal(after.body.data.status, 'partially_refunded');
  assert.equal(after.body.data.refundedAmount, 10000);
  console.log('partial refund confirmed by gateway webhook');

  const bal = await call('/ledger/balances', { headers: auth });
  assert.equal(bal.body.data.balanced, true);

  await WebhookEndpoint.create({
    merchantId: reg.body.data.user.merchantId,
    url: 'http://merchant.test/hook',
    secret: 'whsec_smoke',
  });
  /** @type {string[]} */
  const sent = [];
  const summary = await dispatchOutbox({
    fetchImpl: /** @type {typeof fetch} */ (
      async (_u, init) => (
        sent.push(JSON.parse(String(init?.body)).type),
        new Response('', { status: 200 })
      )
    ),
  });
  assert.ok(summary.delivered >= 3, 'outbox events delivered');
  console.log('outbox delivered:', sent.join(', '));
  console.log('E2E SMOKE OK');
} finally {
  await disconnectDb();
  await mongo.stop();
  for (const s of [apiServer, gwServer3]) s.close();
}
