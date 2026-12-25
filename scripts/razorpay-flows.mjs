// Runs every Razorpay test-mode flow through OUR api and compares the result with Razorpay's own record and with our books.
// Needs (all from the environment, never printed or written): RAZORPAY_KEY_ID (rzp_test_...), RAZORPAY_KEY_SECRET, FLOWS_EMAIL,
// FLOWS_PASSWORD
// (an owner account on the running stack, which has RAZORPAY_ENABLED=true and a public webhook URL, see docs/razorpay.md). Optional:
// API_URL.
// Each flow prints a Checkout test-mode link; open it, pay with a Razorpay test card, and the script carries on when our books show the
// capture.
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = process.env;
const { FLOWS_EMAIL: email, FLOWS_PASSWORD: password } = process.env;
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
const WAIT_MS = 10 * 60 * 1000;

if (!keyId || !keySecret || !email || !password) {
  console.log(
    'razorpay-flows: set RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, FLOWS_EMAIL and FLOWS_PASSWORD in your shell (see docs/razorpay.md); skipping',
  );
  process.exit(0);
}
if (!keyId.startsWith('rzp_test_')) {
  console.error('razorpay-flows: refusing to run with a non-test key');
  process.exit(1);
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const basic = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
/** @type {string} */
let token = '';

/** One call to our api. @param {string} method @param {string} path @param {unknown} [body] */
async function ours(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'idempotency-key': randomUUID(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))).data };
}

/** Razorpay's own record, read with the test key. @param {string} path */
async function razorpay(path) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    headers: { authorization: basic },
  });
  return res.json();
}

/** @param {() => Promise<boolean>} done @param {string} what */
async function waitFor(done, what) {
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    if (await done()) return;
    await sleep(3000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * A new order, a Razorpay payment on it, and the person paying at Checkout; resolves when our books show it captured.
 * @param {number} amount
 */
async function paidPayment(amount) {
  const order = (await ours('POST', '/orders', { amount })).data;
  const payment = (await ours('POST', `/orders/${order.id}/payments`, { gateway: 'razorpay' }))
    .data;
  console.log(`\n  pay ${amount / 100} INR with a test card: ${payment.checkoutUrl}`);
  await waitFor(
    async () => (await ours('GET', `/payments/${payment.id}`)).data?.status === 'captured',
    'the payment to show as captured (is the webhook URL reachable?)',
  );
  return payment;
}

/** @param {{ id: string }} payment @param {number} amount */
async function refund(payment, amount) {
  const res = await ours('POST', `/payments/${payment.id}/refunds`, { amount });
  if (res.status >= 300) return res;
  await waitFor(async () => {
    const rows = (await ours('GET', `/payments/${payment.id}`)).data?.refunds ?? [];
    return rows.every(
      (/** @type {{ status: string }} */ r) => !['pending', 'unknown'].includes(r.status),
    );
  }, 'the refund to settle');
  return res;
}

/**
 * Our books against Razorpay's record for one payment.
 * @param {{ id: string, gatewayPaymentId: string }} payment
 * @returns {Promise<string[]>} what differs
 */
async function differences(payment) {
  const mine = (await ours('GET', `/payments/${payment.id}`)).data;
  const theirs = (await razorpay(`/orders/${payment.gatewayPaymentId}/payments`)).items?.[0];
  const books = (await ours('GET', '/ledger/balances')).data;
  const open = (await ours('GET', '/reconciliation/exceptions?status=open')).data ?? [];
  const payable = books.accounts.find(
    (/** @type {{ account: string }} */ a) => a.account === 'refunds_payable',
  )?.balance;
  /** @type {Array<[boolean, string]>} */
  const checks = [
    [!theirs, 'Razorpay has no payment on this order'],
    [
      theirs?.amount_refunded !== mine.refundedAmount,
      `refunded: Razorpay ${theirs?.amount_refunded}, ours ${mine.refundedAmount}`,
    ],
    [theirs?.amount !== mine.amount, `amount: Razorpay ${theirs?.amount}, ours ${mine.amount}`],
    [!books.balanced, 'our ledger does not balance'],
    [payable !== 0, `refunds_payable is ${payable}, not 0`],
    [
      open.some((/** @type {{ paymentId?: string }} */ e) => e.paymentId === payment.id),
      'a review is open on this payment',
    ],
  ];
  return checks.filter(([wrong]) => wrong).map(([, why]) => why);
}

/** @type {Array<{ name: string, run: () => Promise<{ payment: { id: string, gatewayPaymentId: string }, expect?: string }> }>} */
const FLOWS = [
  {
    name: 'pay and refund in full',
    run: async () => {
      const payment = await paidPayment(10000);
      await refund(payment, 10000);
      return { payment };
    },
  },
  {
    name: 'pay and refund in two parts',
    run: async () => {
      const payment = await paidPayment(10000);
      await refund(payment, 3000);
      await refund(payment, 7000);
      return { payment };
    },
  },
  {
    name: 'a refund above what is left is refused and changes nothing',
    run: async () => {
      const payment = await paidPayment(10000);
      await refund(payment, 6000);
      const over = await ours('POST', `/payments/${payment.id}/refunds`, { amount: 6000 });
      if (over.status < 400) throw new Error(`the over-refund answered ${over.status}`);
      return { payment };
    },
  },
];

token = (await ours('POST', '/auth/login', { email, password })).data?.accessToken ?? '';
if (!token) {
  console.error('razorpay-flows: could not sign in to our api with FLOWS_EMAIL and FLOWS_PASSWORD');
  process.exit(1);
}

/** @type {Array<{ flow: string, ok: boolean, differences: string[] }>} */
const results = [];
for (const flow of FLOWS) {
  console.log(`flow: ${flow.name}`);
  try {
    const { payment } = await flow.run();
    const diff = await differences(payment);
    results.push({ flow: flow.name, ok: diff.length === 0, differences: diff });
  } catch (e) {
    results.push({ flow: flow.name, ok: false, differences: [/** @type {Error} */ (e).message] });
  }
  const last = results.at(-1);
  console.log(`  ${last?.ok ? 'PASS' : 'FAIL'} ${last?.differences.join('; ') ?? ''}`);
}

const date = new Date().toISOString().slice(0, 10);
mkdirSync(new URL('../docs/sde3/', import.meta.url), { recursive: true });
writeFileSync(
  new URL(`../docs/sde3/razorpay-flows-${date}.json`, import.meta.url),
  JSON.stringify({ date, mode: 'test', results }, null, 2) + '\n',
);
console.log(
  `razorpay-flows: ${results.filter((r) => r.ok).length}/${results.length} flows agree with Razorpay and our books`,
);
process.exit(results.every((r) => r.ok) ? 0 : 1);
