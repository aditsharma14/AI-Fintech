// Live Razorpay TEST-mode round trip. Skips (exit 0) unless RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are set.
//   create order -> find it by receipt -> status pending
//   with RAZORPAY_TEST_ORDER_ID (an order you paid in Checkout test mode): status captured -> refund -> refund processed
// Writes a redacted, dated report to docs/sde3/razorpay-e2e-<date>.json. Keys are never printed or written.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRazorpayClient } from '../backend/src/lib/razorpay.js';

const {
  RAZORPAY_KEY_ID: keyId,
  RAZORPAY_KEY_SECRET: keySecret,
  RAZORPAY_TEST_ORDER_ID: paidOrder,
} = process.env;
if (!keyId || !keySecret) {
  console.log(
    'razorpay-e2e: RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET not set, skipping (listed under Needs owner)',
  );
  process.exit(0);
}
if (!keyId.startsWith('rzp_test_')) {
  console.error('razorpay-e2e: refusing to run with a non-test key');
  process.exit(1);
}

const client = createRazorpayClient({ keyId, keySecret });
const reference = `e2e_${Date.now()}`;
/** @type {Array<Record<string, unknown>>} */
const steps = [];
/** @param {string} name @param {() => Promise<unknown>} fn */
const step = async (name, fn) => {
  try {
    steps.push({ name, ok: true, result: await fn() });
  } catch (e) {
    steps.push({
      name,
      ok: false,
      outcome: /** @type {{ outcome?: string }} */ (e).outcome ?? 'error',
    });
  }
};

/** @type {string} */
let orderId = '';
await step('create order', async () => {
  const out = await client.createPayment({
    gateway: 'razorpay',
    paymentId: reference,
    amount: 100,
    currency: 'INR',
  });
  orderId = out.gatewayPaymentId;
  return { gatewayPaymentId: orderId.replace(/\d/g, '#') };
});
await step(
  'find order by receipt',
  async () => (await client.findPayment({ gateway: 'razorpay', reference })).status,
);
await step(
  'status of an unpaid order',
  async () => (await client.getStatus('razorpay', orderId)).status,
);
if (paidOrder) {
  await step(
    'status of the paid order',
    async () => (await client.getStatus('razorpay', paidOrder)).status,
  );
  await step('refund 100 paise', async () => ({
    refund: (
      await client.createRefund({
        gateway: 'razorpay',
        gatewayPaymentId: paidOrder,
        amount: 100,
        reference: `r_${reference}`,
      })
    ).refundId.replace(/\d/g, '#'),
  }));
  await step(
    'refund status',
    async () =>
      (await client.getRefundStatus({ gateway: 'razorpay', reference: `r_${reference}` })).status,
  );
}

const report = {
  date: new Date().toISOString().slice(0, 10),
  mode: 'test',
  paidOrderProvided: Boolean(paidOrder),
  steps,
};
mkdirSync(new URL('../docs/sde3/', import.meta.url), { recursive: true });
writeFileSync(
  new URL(`../docs/sde3/razorpay-e2e-${report.date}.json`, import.meta.url),
  JSON.stringify(report, null, 2) + '\n',
);
console.log(`razorpay-e2e: ${steps.filter((s) => s.ok).length}/${steps.length} steps ok`);
process.exit(steps.every((s) => s.ok) ? 0 : 1);
