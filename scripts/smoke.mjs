// Black-box smoke test for the running Docker Compose stack: everything goes through the nginx frontend URL.
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const BASE = (process.env.SMOKE_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE}/api/v1`;
// Only used to put a payment into the "captured" state on the mock gateway so it accepts the refund.
const MOCKGW = (process.env.SMOKE_MOCKGW_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const SECRET = process.env.WEBHOOK_SECRET_SWIFTPAY ?? 'whsec_dev_swiftpay';
const METRICS_BASE = (process.env.SMOKE_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const METRICS_TOKEN = process.env.METRICS_TOKEN ?? 'dev-metrics-token';
const PROMETHEUS = (process.env.SMOKE_PROMETHEUS_URL ?? 'http://localhost:9090').replace(/\/$/, '');
const AMOUNT = 49900;
const ALLOW_AI_DOWN = process.env.SMOKE_ALLOW_AI_DOWN === 'true';

/** @type {string} */
let currentStep = 'start';
/** @param {string} name @param {() => Promise<void>} fn */
async function step(name, fn) {
  currentStep = name;
  await fn();
  console.log(`ok   ${name}`);
}

/** @param {string} path @param {{ method?: string, token?: string, body?: unknown, idem?: string }} [opts] */
async function api(path, { method = 'GET', token, body, idem } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json, data: json.data };
}

/** Same scheme as the API verifies: HMAC-SHA256 over `${timestamp}.${rawBody}`. Written independently on purpose. */
/** @param {string} raw @param {string} [secret] */
function signedHeader(raw, secret = SECRET) {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}

/** @param {string} raw @param {string} [secret] */
async function postWebhook(raw, secret) {
  const res = await fetch(`${API}/webhooks/swiftpay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-aegis-signature': signedHeader(raw, secret) },
    body: raw,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, data: json.data };
}

/** @param {() => Promise<boolean>} check @param {string} what @param {number} [ms] */
async function waitFor(check, what, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

/** An order and a pending swiftpay payment on it. @param {string} token */
async function placePayment(token) {
  const order = await api('/orders', {
    method: 'POST',
    token,
    idem: `order-${randomUUID()}`,
    body: { amount: AMOUNT },
  });
  assert.equal(order.status, 201, `order returned ${order.status}`);
  const pay = await api(`/orders/${order.data.id}/payments`, {
    method: 'POST',
    token,
    idem: `pay-${randomUUID()}`,
    body: { gateway: 'swiftpay' },
  });
  assert.equal(pay.status, 201, `payment returned ${pay.status}: ${JSON.stringify(pay.body)}`);
  assert.equal(pay.data.status, 'pending');
  return pay.data;
}

/**
 * A forged capture is refused, the real one is processed, and sending it again changes nothing.
 * @param {any} payment @param {string} gatewayPaymentId
 */
async function deliverCaptureWebhooks(payment, gatewayPaymentId) {
  const raw = JSON.stringify({
    id: `evt_smoke_${randomUUID()}`,
    type: 'payment.captured',
    gateway: 'swiftpay',
    createdAt: new Date().toISOString(),
    data: { gatewayPaymentId, reference: payment.id, amount: AMOUNT, currency: 'INR' },
  });
  const forged = await postWebhook(raw, 'not-the-secret');
  assert.equal(forged.status, 401, 'a webhook with the wrong secret must be rejected');
  const first = await postWebhook(raw);
  assert.equal(first.status, 200);
  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.status, 'processed', `first delivery: ${JSON.stringify(first.data)}`);
  const second = await postWebhook(raw);
  assert.equal(second.status, 200);
  assert.equal(second.data.duplicate, true, 'second delivery must be flagged duplicate');
  assert.equal(
    second.data.status,
    'noop',
    `duplicate must change nothing: ${JSON.stringify(second.data)}`,
  );
}

/** @param {string} token @param {string} paymentId */
async function assertCapturedWithTwoEntries(token, paymentId) {
  const detail = await api(`/payments/${paymentId}`, { token });
  assert.equal(detail.data.status, 'captured');
  assert.equal(detail.data.ledgerEntries.length, 2, 'capture must post exactly two ledger entries');
}

/**
 * Makes the mock gateway agree the payment is captured so it will accept a refund.
 * @param {string} gatewayPaymentId @param {number} attempt
 */
async function captureAtMock(gatewayPaymentId, attempt) {
  const pageRes = await fetch(`${MOCKGW}/checkout/${gatewayPaymentId}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'action=pay',
    redirect: 'manual',
  });
  assert.ok(pageRes.status === 303, `mock checkout returned ${pageRes.status}`);
  const mock = await (await fetch(`${MOCKGW}/status/${gatewayPaymentId}`)).json();
  if (mock.status === 'captured') return true;
  console.log(
    `     mock gateway declined attempt ${attempt} (${mock.status}); retrying on a new order`,
  );
  return false;
}

/** Runs inside the api container, so it uses the exact credentials the app runs with. */
const TAMPER_CHECK = `
import { MongoClient } from 'mongodb';
const client = new MongoClient(process.env.MONGO_URL);
await client.connect();
const journal = client.db('aegis').collection('journalentries');
const out = { entries: await journal.countDocuments({}) };
for (const [name, op] of [
  ['update', () => journal.updateOne({}, { $set: { reason: 'tampered' } })],
  ['delete', () => journal.deleteOne({})],
]) {
  try { await op(); out[name] = { ok: true }; } catch (e) { out[name] = { code: e.code, message: String(e.message).slice(0, 120) }; }
}
await client.close();
console.log('RESULT ' + JSON.stringify(out));
`;

const email = `smoke-${randomUUID().slice(0, 8)}@example.com`;
const password = 'correct-horse-1';
/** @type {string} */
let token = '';
/** @type {any} */
let payment;
/** @type {string} */
let gatewayPaymentId = '';

try {
  await step('nginx serves the SPA entry document', async () => {
    const res = await fetch(`${BASE}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /id="root"/);
  });

  await step('register', async () => {
    const r = await api('/auth/register', {
      method: 'POST',
      body: { merchantName: 'Smoke Co', email, password },
    });
    assert.equal(r.status, 201, `register returned ${r.status}: ${JSON.stringify(r.body)}`);
  });

  await step('login', async () => {
    const r = await api('/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200, `login returned ${r.status}: ${JSON.stringify(r.body)}`);
    token = r.data.accessToken;
    assert.ok(token, 'login returned no access token');
  });

  /**
   * One attempt: order, payment, forged then signed capture webhook, duplicate. True when the mock gateway also captured.
   * @param {number} attempt
   */
  async function captureOnce(attempt) {
    payment = await placePayment(token);
    gatewayPaymentId = String(payment.gatewayPaymentId);
    await deliverCaptureWebhooks(payment, gatewayPaymentId);
    await assertCapturedWithTwoEntries(token, payment.id);
    return captureAtMock(gatewayPaymentId, attempt);
  }

  // swiftpay succeeds 97% of the time. The capture the API sees comes from our signed webhook, but the mock
  // must also be in "captured" state to accept the refund, so a rare mock-side failure just retries on a new order.
  await step('create order, payment, signed capture webhook, duplicate is a no-op', async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (await captureOnce(attempt)) return;
    }
    throw new Error('mock gateway declined 5 payments in a row');
  });

  await step('partial refund, confirmed by the gateway refund webhook', async () => {
    const r = await api(`/payments/${payment.id}/refunds`, {
      method: 'POST',
      token,
      idem: `refund-${randomUUID()}`,
      body: { amount: 10000 },
    });
    assert.equal(r.status, 202, `refund returned ${r.status}: ${JSON.stringify(r.body)}`);
    await waitFor(async () => {
      const d = await api(`/payments/${payment.id}`, { token });
      return d.data.status === 'partially_refunded' && d.data.refundedAmount === 10000;
    }, 'payment to become partially_refunded via the refund webhook');
  });

  await step('ledger trial balance is zero', async () => {
    const r = await api('/ledger/balances', { token });
    assert.equal(r.status, 200);
    assert.ok(r.data.totalDebit > 0, 'ledger is empty');
    assert.equal(r.data.totalDebit, r.data.totalCredit, 'debits and credits differ');
    assert.equal(r.data.balanced, true);
  });

  await step('AI score stored on the payment (or "review" fallback if AI is down)', async () => {
    // Scoring is asynchronous (worker), so wait until the payment has been scored.
    /** @type {any} */
    let latest;
    await waitFor(async () => {
      latest = (await api(`/payments/${payment.id}`, { token })).data;
      return latest.riskDecision !== null;
    }, 'the worker to score the payment');
    const { riskScore, riskDecision, riskReasons } = latest;
    assert.ok(['allow', 'review', 'block'].includes(riskDecision), `bad decision ${riskDecision}`);
    if (typeof riskScore === 'number') {
      assert.ok(riskScore >= 0 && riskScore <= 1, `score out of range: ${riskScore}`);
      return;
    }
    // AI is a healthy compose service here, so a missing score means api -> ai wiring is broken.
    assert.ok(
      ALLOW_AI_DOWN && riskDecision === 'review',
      `no AI score stored (decision=${riskDecision}, reasons=${JSON.stringify(riskReasons)}); the api could not reach the ai service`,
    );
    console.log('     AI down: fell back to "review" as designed');
  });

  await step('restricted app Mongo user cannot update or delete a journal entry', async () => {
    const stdout = execFileSync(
      'docker',
      ['compose', 'exec', '-T', 'api', 'node', '--input-type=module', '-e', TAMPER_CHECK],
      { encoding: 'utf8' },
    );
    const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no result from the tamper check: ${stdout}`);
    const out = JSON.parse(line.slice('RESULT '.length));
    assert.ok(out.entries > 0, 'app user could not read journal entries; the check proves nothing');
    assert.equal(
      out.update.code,
      13,
      `journal update must fail with Unauthorized: ${JSON.stringify(out.update)}`,
    );
    assert.equal(
      out.delete.code,
      13,
      `journal delete must fail with Unauthorized: ${JSON.stringify(out.delete)}`,
    );
  });

  await step('trace id continues through nginx and /metrics shows the payment', async () => {
    const trace = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const res = await fetch(`${API}/health`, {
      headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01` },
    });
    assert.equal(res.headers.get('x-trace-id'), trace, 'api did not continue the incoming trace');
    const m = await fetch(`${METRICS_BASE}/metrics`, {
      headers: { authorization: `Bearer ${METRICS_TOKEN}` },
    });
    assert.equal(m.status, 200, `metrics returned ${m.status}`);
    const text = await m.text();
    assert.match(text, /aegis_payments_by_status\{gateway="swiftpay",status="[a-z_]+"\} [1-9]/);
    assert.match(
      text,
      /aegis_http_requests_total\{method="POST",route="\/api\/v1\/webhooks\/:gateway"/,
    );
  });

  await step('prometheus scrapes the api (target is up)', async () => {
    await waitFor(
      async () => {
        const r = await (await fetch(`${PROMETHEUS}/api/v1/targets`)).json();
        return r.data.activeTargets.some((/** @type {any} */ t) => t.health === 'up');
      },
      'prometheus to report the api target up',
      40000,
    );
  });

  console.log('COMPOSE SMOKE OK');
} catch (err) {
  console.error(`\nCOMPOSE SMOKE FAILED at step "${currentStep}":`);
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
