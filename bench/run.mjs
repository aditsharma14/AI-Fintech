// Load benchmark against a running AEGIS stack: payment create, signed webhook ingest and balance reads; writes results/*.json.
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import autocannon from 'autocannon';

const BASE = (process.env.BENCH_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE}/api/v1`;
const SECRET = process.env.WEBHOOK_SECRET_SWIFTPAY ?? 'whsec_dev_swiftpay';
const CONNECTIONS = Number(process.env.BENCH_CONNECTIONS ?? 16);
const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 2000);
const READ_SECONDS = Number(process.env.BENCH_READ_SECONDS ?? 10);
const LABEL = process.env.BENCH_LABEL ?? 'local';

/** @param {string} path @param {RequestInit & { token?: string }} [init] */
async function call(path, { token, ...init } = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  return { status: res.status, body: await res.json() };
}

const email = `bench-${randomUUID().slice(0, 8)}@example.com`;
const reg = await call('/auth/register', {
  method: 'POST',
  body: JSON.stringify({ merchantName: 'Bench Co', email, password: 'correct-horse-1' }),
});
if (reg.status !== 201) throw new Error(`register failed: ${reg.status}`);
const token = reg.body.data.accessToken;

console.log(`preparing ${REQUESTS} orders...`);
/** @type {string[]} */
const orderIds = [];
for (let i = 0; i < REQUESTS; i += 50) {
  const batch = await Promise.all(
    Array.from({ length: Math.min(50, REQUESTS - i) }, () =>
      call('/orders', {
        method: 'POST',
        token,
        headers: { 'idempotency-key': randomUUID() },
        body: JSON.stringify({ amount: 49900 }),
      }),
    ),
  );
  for (const r of batch) {
    if (r.status !== 201) throw new Error(`order setup failed: ${r.status}`);
    orderIds.push(r.body.data.id);
  }
}

/** @param {import('autocannon').Result} r @param {string} name */
const summarise = (r, name) => ({
  name,
  connections: r.connections,
  durationSeconds: r.duration,
  requests: r.requests.total,
  throughputRps: r.requests.average,
  latencyMs: {
    mean: r.latency.average,
    p50: r.latency.p50,
    p90: r.latency.p90,
    p97_5: r.latency.p97_5,
    p99: r.latency.p99,
    max: r.latency.max,
  },
  errors: r.errors,
  timeouts: r.timeouts,
  non2xx: r.non2xx,
});

/** @type {Array<{ id: string, gatewayPaymentId: string }>} */
const payments = [];
let nextOrder = 0;

console.log('benchmark 1: POST /orders/:id/payments');
const createRun = await autocannon({
  url: API,
  connections: CONNECTIONS,
  amount: orderIds.length,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  requests: [
    {
      method: 'POST',
      setupRequest: (/** @type {any} */ req) => ({
        ...req,
        path: `/api/v1/orders/${orderIds[nextOrder++ % orderIds.length]}/payments`,
        headers: { ...req.headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ gateway: 'swiftpay' }),
      }),
      onResponse: (/** @type {number} */ status, /** @type {string} */ body) => {
        if (status === 201) {
          const d = JSON.parse(body).data;
          payments.push({ id: d.id, gatewayPaymentId: d.gatewayPaymentId });
        }
      },
    },
  ],
});

console.log(`benchmark 2: POST /webhooks/swiftpay (signed capture) x ${payments.length}`);
let nextPayment = 0;
const webhookRun = await autocannon({
  url: API,
  connections: CONNECTIONS,
  amount: payments.length,
  requests: [
    {
      method: 'POST',
      setupRequest: (/** @type {any} */ req) => {
        const p = payments[nextPayment++ % payments.length];
        const body = JSON.stringify({
          id: `evt_${randomUUID()}`,
          type: 'payment.captured',
          gateway: 'swiftpay',
          createdAt: new Date().toISOString(),
          data: {
            gatewayPaymentId: p.gatewayPaymentId,
            reference: p.id,
            amount: 49900,
            currency: 'INR',
          },
        });
        const t = Math.floor(Date.now() / 1000);
        const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
        return {
          ...req,
          path: '/api/v1/webhooks/swiftpay',
          headers: { 'content-type': 'application/json', 'x-aegis-signature': `t=${t},v1=${v1}` },
          body,
        };
      },
    },
  ],
});

console.log(`benchmark 3: GET /ledger/balances for ${READ_SECONDS}s`);
const balanceRun = await autocannon({
  url: `${API}/ledger/balances`,
  connections: CONNECTIONS,
  duration: READ_SECONDS,
  headers: { authorization: `Bearer ${token}` },
});

const ledger = await call('/ledger/balances', { token });
const captured = (await call('/payments?status=captured&limit=1', { token })).body.meta;
const result = {
  label: LABEL,
  takenAt: new Date().toISOString(),
  target: BASE,
  machine: {
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    node: process.version,
    note: process.env.BENCH_NOTE ?? 'load generator and system under test share this machine',
  },
  config: { connections: CONNECTIONS, requestsPerWrite: REQUESTS },
  results: [
    summarise(createRun, 'payment_create'),
    summarise(webhookRun, 'webhook_ingest_capture'),
    summarise(balanceRun, 'ledger_balances_read'),
  ],
  postRunChecks: { ledgerBalanced: ledger.body.data.balanced, paymentsListedMeta: captured },
};
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const file = new URL(
  `./results/${result.takenAt.replace(/[:.]/g, '-')}-${LABEL}.json`,
  import.meta.url,
);
writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
console.log(
  JSON.stringify(
    result.results.map((r) => ({
      name: r.name,
      rps: Math.round(r.throughputRps),
      p50: r.latencyMs.p50,
      p99: r.latencyMs.p99,
      non2xx: r.non2xx,
    })),
    null,
    2,
  ),
);
console.log(`wrote ${file.pathname}`);
if (!ledger.body.data.balanced) process.exit(1);
