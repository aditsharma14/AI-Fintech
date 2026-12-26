// Shared game-day harness: boots a local 3-node replica set, API, mockgw, fault proxies, and invariant/alert checks.
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { startFaultProxy } from './faultProxy.mjs';
import { loadConfig } from '../../../backend/src/config.js';
import { createApp } from '../../../backend/src/app.js';
import { connectDb, disconnectDb } from '../../../backend/src/db/connect.js';
import { createGatewayClient } from '../../../backend/src/lib/gatewayClient.js';
import { createAiClient } from '../../../backend/src/lib/aiClient.js';
import { createMockGateways } from '../../../backend/mockgw/app.js';
import { checkInvariants } from '../../../backend/src/services/ledgerInvariants.js';
import { collectMetrics } from '../../../backend/src/services/metricsService.js';
import { renderMetrics, counterSnapshot } from '../../../backend/src/lib/metrics.js';
import { foldDeltas } from '../../../backend/src/services/balanceCheckpoint.js';
import { dispatchOutbox } from '../../../backend/src/workers/outboxDispatcher.js';
import { retryDueEvents } from '../../../backend/src/services/webhookService.js';
import { resolveCreatedPayments } from '../../../backend/src/workers/paymentSweeper.js';
import { resolveRefunds } from '../../../backend/src/workers/refundResolver.js';
import { scorePayments } from '../../../backend/src/workers/riskScorer.js';
import { Payment } from '../../../backend/src/models/payment.js';
import { Refund } from '../../../backend/src/models/refund.js';
import { OutboxEvent } from '../../../backend/src/models/outboxEvent.js';

const requireBackend = createRequire(new URL('../../../backend/package.json', import.meta.url));
const { MongoMemoryReplSet } = requireBackend('mongodb-memory-server');
const mongoose = requireBackend('mongoose');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Starts a controllable merchant webhook sink + stub AI service on loopback ports. */
async function startSupportServers() {
  const sink = { status: 200, received: [], server: null, url: '' };
  sink.server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    sink.received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(sink.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: sink.status < 300 }));
  });
  await new Promise((r) => sink.server.listen(0, '127.0.0.1', () => r(undefined)));
  sink.url = `http://127.0.0.1:${sink.server.address().port}/hook`;

  const ai = { calls: 0, server: null, url: '' };
  ai.server = http.createServer(async (req, res) => {
    ai.calls += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        riskScore: 0.12,
        decision: 'allow',
        topReasons: ['low_velocity'],
        modelVersion: 'gameday-stub',
      }),
    );
  });
  await new Promise((r) => ai.server.listen(0, '127.0.0.1', () => r(undefined)));
  ai.url = `http://127.0.0.1:${ai.server.address().port}`;
  return { sink, ai };
}

/** Builds test config for local game-day stack. */
function buildLocalConfig(gwProxyUrl, aiProxyUrl, opts) {
  return loadConfig({
    NODE_ENV: 'test',
    BCRYPT_COST: '4',
    MOCKGW_URL: gwProxyUrl,
    GATEWAY_TIMEOUT_MS: String(opts.gatewayTimeoutMs ?? 500),
    AI_URL: aiProxyUrl,
    AI_TIMEOUT_MS: '400',
    OUTBOX_BASE_DELAY_MS: '50',
    OUTBOX_MAX_ATTEMPTS: String(opts.outboxMaxAttempts ?? 3),
    ALLOW_PRIVATE_WEBHOOK_URLS: 'true',
  });
}

/** Listens on a free loopback port. @param {{ listen: Function }} app */
const listenOnLoopback = (app) =>
  new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });

/**
 * The mock gateways, whose webhooks go to the API once `apiUrl()` knows where it listens.
 * @param {any} opts @param {() => string} apiUrl
 */
async function startMockGateway(opts, apiUrl) {
  const mockgw = createMockGateways({
    healthy: opts.healthyGateway ?? true,
    fetchImpl: (url, init) =>
      fetch(String(url).replace('http://placeholder.invalid', apiUrl()), init),
    apiUrl: 'http://placeholder.invalid',
  });
  const gwServer = await listenOnLoopback(mockgw.app);
  return { gwServer, gwUrl: `http://127.0.0.1:${gwServer.address().port}` };
}

/**
 * Closes every connection and server, the fault proxies, the database and the replica set.
 * @param {{ rs: any, servers: any[], proxies: any[] }} parts
 */
async function stopStack({ rs, servers, proxies }) {
  for (const server of servers) server.closeAllConnections();
  await Promise.all([
    ...servers.map((server) => new Promise((r) => server.close(r))),
    ...proxies.map((proxy) => proxy.close()),
  ]);
  await disconnectDb();
  await rs.stop();
}

/** Boots a full local game-day environment with a 3-node MongoMemoryReplSet and fault proxies. */
export async function startLocalStack(opts = {}) {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 3 } });
  await connectDb(rs.getUri(), 'gameday', { applyValidator: true });
  const support = await startSupportServers();
  const aiProxy = await startFaultProxy(support.ai.url);
  let apiUrl = '';
  const { gwServer, gwUrl } = await startMockGateway(opts, () => apiUrl);
  const gwProxy = await startFaultProxy(gwUrl);
  const config = buildLocalConfig(gwProxy.url, aiProxy.url, opts);
  const gatewayClient = createGatewayClient(config);
  const aiClient = createAiClient(config);
  const app = createApp(config, { gatewayClient, aiClient });
  const apiServer = await listenOnLoopback(app);
  apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
  return {
    rs,
    mongoose,
    config,
    app,
    apiUrl,
    gwUrl,
    gwProxy,
    aiProxy,
    sink: support.sink,
    aiStub: support.ai,
    gatewayClient,
    aiClient,
    close: () =>
      stopStack({
        rs,
        servers: [apiServer, gwServer, support.sink.server, support.ai.server],
        proxies: [gwProxy, aiProxy],
      }),
  };
}

/** Sends a JSON API request and returns status + parsed JSON body. */
export async function apiCall(apiUrl, path, { method = 'GET', token, body, idem } = {}) {
  try {
    const res = await fetch(`${apiUrl}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(idem ? { 'idempotency-key': idem } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, data: json.data, body: json };
  } catch (err) {
    return { status: 599, data: undefined, body: { error: String(err) } };
  }
}

/** Registers a merchant and configures its webhook endpoint to point at the local sink. */
export async function registerAndHook(stack, name = 'GameDay Co') {
  const email = `gd-${randomUUID()}@example.com`;
  const reg = await apiCall(stack.apiUrl, '/auth/register', {
    method: 'POST',
    body: { merchantName: name, email, password: 'correct-horse-1' },
  });
  assert.equal(reg.status, 201, `register failed: ${reg.status}`);
  const token = reg.data.accessToken;
  const hook = await apiCall(stack.apiUrl, '/webhook-endpoint', {
    method: 'PUT',
    token,
    body: { url: stack.sink.url },
    idem: randomUUID(),
  });
  assert.equal(hook.status, 200, `webhook endpoint setup failed: ${hook.status}`);
  return { token, merchantId: reg.data.user.merchantId };
}

/** Creates an order + payment on the chosen gateway. */
export async function createOrderAndPayment(stack, token, gateway = 'swiftpay', amount = 10000) {
  const order = await apiCall(stack.apiUrl, '/orders', {
    method: 'POST',
    token,
    body: { amount },
    idem: randomUUID(),
  });
  assert.equal(order.status, 201);
  const pay = await apiCall(stack.apiUrl, `/orders/${order.data.id}/payments`, {
    method: 'POST',
    token,
    body: { gateway },
    idem: randomUUID(),
  });
  return { orderId: order.data.id, paymentRes: pay };
}

/** Completes payment on mockgw checkout. */
export async function payAtMockgw(gwUrl, gatewayPaymentId) {
  await fetch(`${gwUrl}/checkout/${gatewayPaymentId}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'action=pay',
    redirect: 'manual',
  });
}

/** Polls until a payment reaches one of the target statuses. */
export async function waitForPaymentStatus(apiUrl, token, paymentId, statuses) {
  for (let i = 0; i < 60; i++) {
    const res = await apiCall(apiUrl, `/payments/${paymentId}`, { token });
    if (res.status === 200 && statuses.includes(res.data?.status)) return res.data;
    await sleep(50);
  }
  throw new Error(`Payment ${paymentId} did not reach ${statuses.join('|')}`);
}

/** Runs worker recovery + dispatch passes until queues settle or passes exhaust. */
export async function drainWorker(stack, { passes = 5, staleAfterMs = 0, olderThanMs = 0 } = {}) {
  for (let i = 0; i < passes; i++) {
    await resolveCreatedPayments({ gatewayClient: stack.gatewayClient, olderThanMs });
    await retryDueEvents();
    await resolveRefunds({ gatewayClient: stack.gatewayClient, staleAfterMs });
    await dispatchOutbox({
      fetchImpl: fetch,
      baseDelayMs: stack.config.OUTBOX_BASE_DELAY_MS,
      maxAttempts: stack.config.OUTBOX_MAX_ATTEMPTS,
    });
    await scorePayments({ aiClient: stack.aiClient });
    await foldDeltas();
    await sleep(40);
  }
}

/** Collects Prometheus samples and evaluates key alert thresholds from docker/alerts.yml. */
export async function snapshotMetricsAndAlerts() {
  const families = await collectMetrics();
  const text = renderMetrics(families);
  const byName = Object.fromEntries(families.map((f) => [f.name, f.samples]));
  const scalar = (name) => byName[name]?.[0]?.value ?? 0;
  const statusVal = (name, status) =>
    byName[name]?.find((s) => s.labels.status === status)?.value ?? 0;
  const attempts = counterSnapshot('aegis_txn_attempts_total', { name: 'capture' });
  const retries = counterSnapshot('aegis_txn_retries_total', { name: 'capture' });
  return {
    text,
    metrics: {
      unsettledRefundAgeSec: scalar('aegis_refund_oldest_unsettled_age_seconds'),
      refundsUnknown: statusVal('aegis_refunds_by_status', 'unknown'),
      outboxPending: statusVal('aegis_outbox_events_by_status', 'pending'),
      outboxDead: statusVal('aegis_outbox_events_by_status', 'dead'),
      outboxOldestSec: scalar('aegis_outbox_oldest_pending_age_seconds'),
      webhookDeferred: statusVal('aegis_webhook_events_by_status', 'deferred'),
      webhookOldestSec: scalar('aegis_webhook_oldest_deferred_age_seconds'),
      unfoldedDeltas: scalar('aegis_balance_unfolded_deltas'),
      txnAttemptsCapture: attempts,
      txnRetriesCapture: retries,
    },
    alerts: {
      OutboxDeadLetters: statusVal('aegis_outbox_events_by_status', 'dead') > 0,
      OutboxBacklog: scalar('aegis_outbox_oldest_pending_age_seconds') > 600,
      WebhookBacklog: scalar('aegis_webhook_oldest_deferred_age_seconds') > 300,
      RefundsUnknown: statusVal('aegis_refunds_by_status', 'unknown') > 0,
      StuckRefunds: scalar('aegis_refund_oldest_unsettled_age_seconds') > 300,
    },
  };
}

/** Asserts core post-scenario invariants: balanced ledger, no double capture/refund, outbox drained. */
export async function assertPostConditions({ allowDeadOutbox = false } = {}) {
  await foldDeltas();
  const problems = await checkInvariants();
  assert.deepEqual(problems, [], `Ledger invariant violations: ${problems.join('; ')}`);

  const capturedByOrder = await Payment.aggregate([
    { $match: { status: { $in: ['captured', 'partially_refunded', 'refunded'] } } },
    { $group: { _id: '$orderId', count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]);
  assert.equal(capturedByOrder.length, 0, 'Duplicate capture detected on an order');

  const payments = await Payment.find({}).lean();
  for (const p of payments) {
    const processed = await Refund.aggregate([
      { $match: { paymentId: p._id, status: 'processed' } },
      { $group: { _id: null, sum: { $sum: '$amount' } } },
    ]);
    const sum = processed[0]?.sum ?? 0;
    assert.equal(p.refundedAmount, sum, `Payment ${p._id} refundedAmount mismatch`);
    assert.ok(p.refundedAmount <= p.amount, `Payment ${p._id} over-refunded`);
  }

  const pendingOutbox = await OutboxEvent.countDocuments({ status: 'pending' });
  assert.equal(pendingOutbox, 0, `Outbox not drained: ${pendingOutbox} pending`);
  if (!allowDeadOutbox) {
    const deadOutbox = await OutboxEvent.countDocuments({ status: 'dead' });
    assert.equal(deadOutbox, 0, `Unexpected dead outbox events: ${deadOutbox}`);
  }
}
