// Chaos run against the compose stack (CHAOS=true, flakypay, upislow): load payments and refunds, then assert the invariants still hold.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const BASE = (process.env.CHAOS_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE}/api/v1`;
const MOCKGW = (process.env.CHAOS_MOCKGW_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const N = Number(process.env.CHAOS_PAYMENTS ?? 60);
const WAIT_MS = Number(process.env.CHAOS_WAIT_SECONDS ?? 240) * 1000;
const GATEWAYS = ['swiftpay', 'flakypay', 'upislow'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body, idem } = {}) {
  try {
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
    return { status: res.status, data: json.data, body: json };
  } catch (err) {
    return { status: 599, data: undefined, body: { error: String(err) } };
  }
}
const pay = (gatewayPaymentId) =>
  fetch(`${MOCKGW}/checkout/${gatewayPaymentId}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'action=pay',
    redirect: 'manual',
  }).catch(() => {});

const email = `chaos-${randomUUID()}@example.com`;
const reg = await api('/auth/register', {
  method: 'POST',
  body: { merchantName: 'Chaos Co', email, password: 'correct-horse-1' },
});
assert.equal(reg.status, 201, `register failed: ${reg.status}`);
const token = reg.data.accessToken;

// 1. Payments across all three gateways. A create that fails or times out is left to the sweeper, as in production.
const payments = [];
for (let i = 0; i < N; i++) {
  const gateway = GATEWAYS[i % GATEWAYS.length];
  const order = await api('/orders', {
    method: 'POST',
    token,
    body: { amount: 10000 + i * 100 },
    idem: randomUUID(),
  });
  assert.equal(order.status, 201, `order failed: ${order.status}`);
  const res = await api(`/orders/${order.data.id}/payments`, {
    method: 'POST',
    token,
    body: { gateway },
    idem: randomUUID(),
  });
  payments.push({
    orderId: order.data.id,
    gateway,
    id: res.status === 201 ? res.data.id : null,
    createStatus: res.status,
    paid: false,
  });
}
console.log(
  `created ${payments.filter((p) => p.id).length}/${N} payments directly; ${payments.filter((p) => !p.id).length} left to the sweeper`,
);

// Resolve ids of payments whose create call failed or timed out (the sweeper may have created them at the gateway).
async function discover() {
  for (const p of payments.filter((x) => !x.id)) {
    const list = await api(`/payments?limit=100`, { token });
    const hit = (list.data ?? []).find((x) => x.orderId === p.orderId);
    if (hit) p.id = hit.id;
  }
}

const TERMINAL = ['captured', 'failed', 'expired', 'partially_refunded', 'refunded'];
const detail = async (id) => (await api(`/payments/${id}`, { token })).data;

// 2. Customers pay: every payment that reached `pending` gets its mock checkout completed once.
const deadline = Date.now() + WAIT_MS;
while (Date.now() < deadline) {
  await discover();
  let open = 0;
  for (const p of payments.filter((x) => x.id)) {
    const d = await detail(p.id);
    if (!d) {
      open += 1;
      continue;
    }
    if (d.status === 'pending' && !p.paid && d.gatewayPaymentId) {
      p.paid = true;
      await pay(d.gatewayPaymentId);
    }
    if (!TERMINAL.includes(d.status)) open += 1;
  }
  if (payments.some((x) => !x.id)) open += 1;
  if (open === 0) break;
  await sleep(5000);
}

// 3. Refund half of the captured payments, retrying the same Idempotency-Key through errors.
const finalStates = [];
for (const p of payments.filter((x) => x.id)) finalStates.push({ p, d: await detail(p.id) });
const captured = finalStates.filter(({ d }) => d?.status === 'captured');
const refunds = [];
for (const { p } of captured.filter((_, i) => i % 2 === 0)) {
  const idem = randomUUID();
  let res;
  for (let attempt = 0; attempt < 6; attempt++) {
    res = await api(`/payments/${p.id}/refunds`, {
      method: 'POST',
      token,
      body: { amount: 1000 },
      idem,
    });
    if (res.status < 500) break;
    await sleep(1000);
  }
  if (res.status === 201 || res.status === 202)
    refunds.push({ paymentId: p.id, refundId: res.data.id });
  else console.log(`refund for ${p.id} answered ${res.status} (not accepted, so nothing is owed)`);
}
console.log(`${captured.length} captured; ${refunds.length} refunds accepted`);
const refundDeadline = Date.now() + WAIT_MS;
while (Date.now() < refundDeadline) {
  let open = 0;
  for (const r of refunds) {
    const d = await detail(r.paymentId);
    const mine = d.refunds.find((x) => x.id === r.refundId);
    if (!mine || !['processed', 'failed'].includes(mine.status)) open += 1;
  }
  if (open === 0) break;
  await sleep(5000);
}

// 4. Invariants.
let failures = 0;
const check = (ok, msg) => {
  if (!ok) {
    failures += 1;
    console.error(`FAIL  ${msg}`);
  } else console.log(`ok    ${msg}`);
};

const bal = await api('/ledger/balances', { token });
check(
  bal.data?.balanced === true && bal.data.totalDebit === bal.data.totalCredit,
  'ledger balanced (debits == credits)',
);

const states = [];
for (const p of payments.filter((x) => x.id)) states.push({ p, d: await detail(p.id) });
const byOrder = new Map();
for (const { p, d } of states)
  if (['captured', 'partially_refunded', 'refunded'].includes(d.status))
    byOrder.set(p.orderId, (byOrder.get(p.orderId) ?? 0) + 1);
check(
  [...byOrder.values()].every((n) => n === 1),
  'no order has more than one captured payment',
);

// Our state must agree with the gateway's, so no capture is lost. Non-terminal payments are fine only if the gateway also has not finished
// them.
let disagreements = 0;
for (const { p, d } of states) {
  const g = await (await fetch(`${MOCKGW}/status/${d.gatewayPaymentId}`)).json().catch(() => ({}));
  const ours = d.status;
  const gw = g.status;
  const ok =
    (gw === 'captured' && ['captured', 'partially_refunded', 'refunded'].includes(ours)) ||
    (gw === 'failed' && ['failed', 'expired'].includes(ours)) ||
    (['pending', 'created'].includes(gw) && ['pending', 'expired', 'failed'].includes(ours)) ||
    (gw === undefined && ['failed', 'created'].includes(ours));
  if (!ok) {
    disagreements += 1;
    console.error(`  ${p.gateway} payment ${p.id}: ours=${ours} gateway=${gw}`);
  }
}
check(disagreements === 0, 'every payment agrees with the gateway (no lost or phantom captures)');

let badRefunds = 0;
for (const r of refunds) {
  const d = await detail(r.paymentId);
  const mine = d.refunds.find((x) => x.id === r.refundId);
  const processed = d.refunds
    .filter((x) => x.status === 'processed')
    .reduce((s, x) => s + x.amount, 0);
  if (!mine || !['processed', 'failed'].includes(mine.status) || d.refundedAmount !== processed) {
    badRefunds += 1;
    console.error(
      `  refund ${r.refundId}: status=${mine?.status} refundedAmount=${d.refundedAmount} processed=${processed}`,
    );
  }
}
check(
  badRefunds === 0,
  'every accepted refund reached processed or failed, and refundedAmount equals the processed refunds',
);

const run = (service, args) =>
  execFileSync('docker', ['compose', 'exec', '-T', service, ...args], { encoding: 'utf8' });
try {
  run('api', ['node', 'scripts/check-ledger-invariants.js']);
  check(
    true,
    'journal invariants (entries balanced, trial balance zero, snapshots equal the journal)',
  );
} catch (err) {
  check(false, `journal invariants: ${String(err.stdout ?? err.message).slice(0, 500)}`);
}
try {
  const out = run('worker', ['node', 'scripts/reconcile-now.js']).trim().split('\n').pop();
  const recon = JSON.parse(out);
  console.log(`recon open exceptions: ${JSON.stringify(recon.open)}`);
  check(
    recon.open.length === 0,
    'reconciliation raised no exceptions (no fault was injected into settlement data)',
  );
} catch (err) {
  check(false, `reconciliation run: ${String(err.stdout ?? err.message).slice(0, 500)}`);
}

console.log(
  `${failures === 0 ? 'CHAOS RUN PASSED' : 'CHAOS RUN FAILED'}: ${states.length} payments, ${refunds.length} refunds`,
);
process.exit(failures === 0 ? 0 : 1);
