// Multi-merchant load (S10): BENCH_MERCHANTS merchants (default 1000), traffic Zipf-skewed (BENCH_ZIPF, default 1.1) so a few
// merchants are hot. Same three scenarios as run.mjs, so the numbers compare with the single-merchant results in results/.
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
const MERCHANTS = Number(process.env.BENCH_MERCHANTS ?? 1000);
const ZIPF = Number(process.env.BENCH_ZIPF ?? 1.1);
const LABEL = process.env.BENCH_LABEL ?? 'multi-local';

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

/** Runs `fn` over 0..n-1 with at most `width` in flight. @param {number} n @param {number} width @param {(i: number) => Promise<void>} fn */
async function pool(n, width, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < n) await fn(next++);
    }),
  );
}

// Zipf: merchant of rank r (1-based) gets weight 1 / r^s. Sampling by inverse CDF over the cumulative weights.
const cumulative = [];
let total = 0;
for (let r = 1; r <= MERCHANTS; r++) cumulative.push((total += 1 / r ** ZIPF));
/** @returns {number} 0-based merchant index */
const pick = () => {
  const x = Math.random() * total;
  let lo = 0;
  let hi = MERCHANTS - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

console.log(`registering ${MERCHANTS} merchants...`);
/** @type {string[]} */
const tokens = new Array(MERCHANTS);
const run = randomUUID().slice(0, 8);
await pool(MERCHANTS, 8, async (i) => {
  const reg = await call('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      merchantName: `Bench ${i}`,
      email: `bench-${run}-${i}@example.com`,
      password: 'correct-horse-1',
    }),
  });
  if (reg.status !== 201) throw new Error(`register ${i} failed: ${reg.status}`);
  tokens[i] = reg.body.data.accessToken;
});

console.log(`preparing ${REQUESTS} orders, Zipf s=${ZIPF}...`);
/** @type {Array<{ merchant: number, orderId: string }>} */
const orders = [];
const owners = Array.from({ length: REQUESTS }, pick);
await pool(REQUESTS, 32, async (i) => {
  const r = await call('/orders', {
    method: 'POST',
    token: tokens[owners[i]],
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({ amount: 49900 }),
  });
  if (r.status !== 201) throw new Error(`order setup failed: ${r.status}`);
  orders.push({ merchant: owners[i], orderId: r.body.data.id });
});
const perMerchant = new Map();
for (const o of orders) perMerchant.set(o.merchant, (perMerchant.get(o.merchant) ?? 0) + 1);
const counts = [...perMerchant.values()].sort((a, b) => b - a);
const skew = {
  merchantsWithTraffic: counts.length,
  hottestMerchantShare: counts[0] / REQUESTS,
  top10Share: counts.slice(0, 10).reduce((a, b) => a + b, 0) / REQUESTS,
};
console.log('skew', JSON.stringify(skew));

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
console.log('benchmark 1: POST /orders/:id/payments (many merchants)');
const createRun = await autocannon({
  url: API,
  connections: CONNECTIONS,
  amount: orders.length,
  requests: [
    {
      method: 'POST',
      setupRequest: (/** @type {any} */ req) => {
        const o = orders[nextOrder++ % orders.length];
        return {
          ...req,
          path: `/api/v1/orders/${o.orderId}/payments`,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens[o.merchant]}`,
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({ gateway: 'swiftpay' }),
        };
      },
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

console.log(
  `benchmark 3: GET /ledger/balances for ${READ_SECONDS}s, merchant chosen Zipf per request`,
);
const balanceRun = await autocannon({
  url: `${API}/ledger/balances`,
  connections: CONNECTIONS,
  duration: READ_SECONDS,
  requests: [
    {
      method: 'GET',
      setupRequest: (/** @type {any} */ req) => ({
        ...req,
        path: '/api/v1/ledger/balances',
        headers: { authorization: `Bearer ${tokens[pick()]}` },
      }),
    },
  ],
});

// Every merchant that had traffic must end balanced.
const active = [...perMerchant.keys()];
let unbalanced = 0;
await pool(active.length, 16, async (i) => {
  const l = await call('/ledger/balances', { token: tokens[active[i]] });
  if (!l.body.data.balanced) unbalanced++;
});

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
  config: {
    connections: CONNECTIONS,
    requestsPerWrite: REQUESTS,
    merchants: MERCHANTS,
    zipfExponent: ZIPF,
    skew,
  },
  results: [
    summarise(createRun, 'payment_create'),
    summarise(webhookRun, 'webhook_ingest_capture'),
    summarise(balanceRun, 'ledger_balances_read'),
  ],
  postRunChecks: { merchantsChecked: active.length, merchantsUnbalanced: unbalanced },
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
  ),
);
console.log(`wrote ${file.pathname}`);
if (unbalanced > 0) process.exit(1);
