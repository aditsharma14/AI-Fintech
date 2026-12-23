// Razorpay test-mode adapter wired behind the gateway interface: off by default, live keys refused, and the full money path run against
// fixtures. NEVER RUN AGAINST RAZORPAY: the fixtures follow the documented shapes and no request leaves this process (D80).
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createGatewayClient } from '../src/lib/gatewayClient.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import * as ledger from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { resolveCreatedPayments } from '../src/workers/paymentSweeper.js';

/** @param {string} name */
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/razorpay/${name}.json`, import.meta.url), 'utf8'));

const SECRET = 'rzp_whsec_test_0123456789';
const ENV = {
  NODE_ENV: 'test',
  BCRYPT_COST: '4',
  RAZORPAY_ENABLED: 'true',
  RAZORPAY_KEY_ID: 'rzp_test_abc123',
  RAZORPAY_KEY_SECRET: 'key_secret_value_1234',
  WEBHOOK_SECRET_RAZORPAY: SECRET,
};

/** @type {Array<{ method: string, path: string, body: any }>} */
let calls = [];
/** @type {Record<string, any>} routes by "METHOD /path?query"; an Error value makes the request fail like a timeout */
let routes = {};
/** @type {typeof fetch} */
const fakeFetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const key = `${init.method ?? 'GET'} ${url.pathname}${url.search}`;
  calls.push({
    method: init.method ?? 'GET',
    path: url.pathname + url.search,
    body: init.body ? JSON.parse(String(init.body)) : undefined,
  });
  const route = routes[key];
  if (!route) throw new Error(`unexpected request ${key}`);
  if (route instanceof Error) throw route;
  return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
};

/** @type {import('express').Express} */
let rzp;
/** @type {import('express').Express} */
let plain;
beforeAll(async () => {
  ({ app: plain } = await startTestApp());
  const config = loadConfig(ENV);
  rzp = createApp(config, {
    gatewayClient: createGatewayClient(config, { razorpayFetch: fakeFetch }),
  });
});
afterAll(stopTestApp);

/** A signed Razorpay webhook, exactly as Razorpay sends it: hex HMAC of the raw body, event id in a header. */
function hook(
  /** @type {import('express').Express} */ app,
  /** @type {object} */ body,
  eventId = 'evt_1',
  secret = SECRET,
) {
  const raw = JSON.stringify(body);
  const req = request(app)
    .post('/api/v1/webhooks/razorpay')
    .set('content-type', 'application/json');
  if (secret)
    req.set('x-razorpay-signature', createHmac('sha256', secret).update(raw).digest('hex'));
  if (eventId) req.set('x-razorpay-event-id', eventId);
  return req.send(raw);
}

let seq = 0;
/** A merchant with a Razorpay payment in `pending`, order id unique per call. */
async function pendingRazorpayPayment(amount = 49900) {
  const m = await registerMerchant(rzp);
  const orderId = `order_Wire${String(++seq).padStart(8, '0')}`;
  calls = []; // each scenario reads only its own requests, so test order never matters
  routes = {
    'POST /v1/orders': { body: { ...fixture('order_created'), id: orderId, amount } },
  };
  const auth = { Authorization: `Bearer ${m.token}` };
  const order = await request(rzp)
    .post('/api/v1/orders')
    .set({ ...auth, 'Idempotency-Key': `o${seq}` })
    .send({ amount });
  const res = await request(rzp)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set({ ...auth, 'Idempotency-Key': `p${seq}` })
    .send({ gateway: 'razorpay' });
  return { ...m, auth, orderId, res, payment: res.body.data };
}

const capturedHook = (/** @type {string} */ orderId, amount = 49900) => {
  const body = fixture('webhook_payment_captured');
  body.payload.payment.entity.order_id = orderId;
  body.payload.payment.entity.amount = amount;
  return body;
};

describe('reconciliation scope', () => {
  it('only gateways with a settlement source are reconciled (the chaos job runs reconcile-now.js over this list)', async () => {
    const { GATEWAYS, RECONCILED_GATEWAYS } = await import('../src/lib/gateways.js');
    expect(GATEWAYS).toContain('razorpay');
    expect(RECONCILED_GATEWAYS).toEqual(['swiftpay', 'flakypay', 'upislow']);
    const { readFileSync } = await import('node:fs');
    for (const f of ['../scripts/reconcile-now.js', '../src/workers/runWorker.js'])
      expect(readFileSync(new URL(f, import.meta.url), 'utf8')).toContain('RECONCILED_GATEWAYS');
  });
});

describe('off by default', () => {
  it('a payment on razorpay is refused with a clear code and creates nothing; its webhook route is unknown', async () => {
    const m = await registerMerchant(plain);
    const auth = { Authorization: `Bearer ${m.token}` };
    const order = await request(plain)
      .post('/api/v1/orders')
      .set({ ...auth, 'Idempotency-Key': 'off-1' })
      .send({ amount: 1000 });
    const before = await Payment.countDocuments({ merchantId: m.merchantId });
    const res = await request(plain)
      .post(`/api/v1/orders/${order.body.data.id}/payments`)
      .set({ ...auth, 'Idempotency-Key': 'off-2' })
      .send({ gateway: 'razorpay' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('GATEWAY_DISABLED');
    expect(await Payment.countDocuments({ merchantId: m.merchantId })).toBe(before);
    expect((await hook(plain, capturedHook('order_x'), 'evt_off')).status).toBe(404);
  });
});

describe('live keys are refused at startup', () => {
  it.each([
    ['live key id, enabled', { RAZORPAY_KEY_ID: 'rzp_live_abc123' }],
    [
      'live key id, adapter switched off',
      { RAZORPAY_ENABLED: 'false', RAZORPAY_KEY_ID: 'rzp_live_abc123' },
    ],
    ['a key id that is not a test key', { RAZORPAY_KEY_ID: 'abc123' }],
    ['enabled without a key secret', { RAZORPAY_KEY_SECRET: undefined }],
    ['enabled without a webhook secret', { WEBHOOK_SECRET_RAZORPAY: undefined }],
  ])('%s', (_name, change) => {
    expect(() => loadConfig({ ...ENV, ...change })).toThrow(/razorpay/i);
  });

  it('the message never contains the key secret', () => {
    try {
      loadConfig({ ...ENV, RAZORPAY_KEY_ID: 'rzp_live_abc123' });
    } catch (e) {
      expect(String(/** @type {Error} */ (e).message)).not.toContain(ENV.RAZORPAY_KEY_SECRET);
    }
  });

  it('an empty key id (a blank compose variable) counts as not set', () => {
    expect(loadConfig({ NODE_ENV: 'test', RAZORPAY_KEY_ID: '' }).RAZORPAY_ENABLED).toBe('false');
  });

  it('is valid and off with no razorpay settings at all', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).RAZORPAY_ENABLED).toBe('false');
  });
});

describe('the money path through the Razorpay adapter', () => {
  it('create, capture by webhook, refund, refund webhook: ledger balanced and every step exactly once', async () => {
    const p = await pendingRazorpayPayment(49900);
    expect(p.res.status).toBe(201);
    expect(p.payment).toMatchObject({
      gateway: 'razorpay',
      status: 'pending',
      gatewayPaymentId: p.orderId,
    });
    expect(calls.find((c) => c.path === '/v1/orders')?.body).toMatchObject({
      amount: 49900,
      currency: 'INR',
      receipt: p.payment.id,
    });

    const cap = await hook(rzp, capturedHook(p.orderId), 'evt_cap_1');
    expect(cap.status).toBe(200);
    expect((await Payment.findById(p.payment.id))?.status).toBe('captured');
    const dup = await hook(rzp, capturedHook(p.orderId), 'evt_cap_1'); // Razorpay retries: same event id
    expect(dup.status).toBe(200);
    expect(
      await JournalEntry.countDocuments({ merchantId: p.merchantId, reference: p.payment.id }),
    ).toBe(2);
    expect(await WebhookEvent.countDocuments({ gateway: 'razorpay', eventId: 'evt_cap_1' })).toBe(
      1,
    );

    routes = {
      [`GET /v1/orders/${p.orderId}/payments`]: { body: fixture('order_payments_captured') },
      'POST /v1/payments/pay_Syn000000002/refund': { body: fixture('refund_created') },
    };
    const refund = await request(rzp)
      .post(`/api/v1/payments/${p.payment.id}/refunds`)
      .set({ ...p.auth, 'Idempotency-Key': 'rf-1' })
      .send({ amount: 10000 });
    expect(refund.status).toBe(202);
    const refundId = refund.body.data.id;
    expect(calls.find((c) => c.path.endsWith('/refund'))?.body).toMatchObject({
      amount: 10000,
      receipt: refundId,
    });

    const body = fixture('webhook_refund_processed');
    body.payload.payment.entity.order_id = p.orderId;
    body.payload.refund.entity.receipt = refundId;
    body.payload.refund.entity.amount = 10000;
    expect((await hook(rzp, body, 'evt_ref_1')).status).toBe(200);
    expect((await hook(rzp, body, 'evt_ref_1')).status).toBe(200);
    expect((await Refund.findById(refundId))?.status).toBe('processed');
    expect((await ledger.getBalances(p.merchantId)).balanced).toBe(true);
    expect(await checkInvariants()).toEqual([]);
  });

  it('a refund event that arrives before the capture is held and applied once the capture lands', async () => {
    const p = await pendingRazorpayPayment(20000);
    // Capture is not in yet, so the refund cannot exist either: the event must not be lost or applied wrongly.
    const body = fixture('webhook_refund_processed');
    body.payload.payment.entity.order_id = p.orderId;
    body.payload.refund.entity.receipt = '0'.repeat(24);
    body.payload.refund.entity.amount = 5000;
    expect((await hook(rzp, body, 'evt_early_ref')).status).toBe(200);
    const stored = await WebhookEvent.findOne({ gateway: 'razorpay', eventId: 'evt_early_ref' });
    expect(stored?.status).toBe('deferred');
    expect((await hook(rzp, capturedHook(p.orderId, 20000), 'evt_cap_2')).status).toBe(200);
    expect((await Payment.findById(p.payment.id))?.status).toBe('captured');
    expect(await checkInvariants()).toEqual([]);
  });

  it('a webhook with a wrong signature, a missing signature or a missing event id writes nothing', async () => {
    const p = await pendingRazorpayPayment(10000);
    const before = await WebhookEvent.countDocuments({ gateway: 'razorpay' });
    expect(
      (await hook(rzp, capturedHook(p.orderId, 10000), 'evt_bad', 'not-the-secret-0123456789'))
        .status,
    ).toBe(401);
    expect((await hook(rzp, capturedHook(p.orderId, 10000), 'evt_nosig', '')).status).toBe(401);
    expect((await hook(rzp, capturedHook(p.orderId, 10000), '')).status).toBe(400);
    expect(await WebhookEvent.countDocuments({ gateway: 'razorpay' })).toBe(before);
    expect((await Payment.findById(p.payment.id))?.status).toBe('pending');
  });

  it('an event type we do not act on is acknowledged and stored nowhere', async () => {
    const p = await pendingRazorpayPayment(10000);
    const before = await WebhookEvent.countDocuments({ gateway: 'razorpay' });
    const body = capturedHook(p.orderId, 10000);
    body.event = 'payment.authorized';
    const res = await hook(rzp, body, 'evt_auth');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ignored');
    expect(await WebhookEvent.countDocuments({ gateway: 'razorpay' })).toBe(before);
  });

  it('a timeout creating the order leaves the payment `created`; the sweeper finds the order by receipt and never creates a second one', async () => {
    const m = await registerMerchant(rzp);
    const auth = { Authorization: `Bearer ${m.token}` };
    const order = await request(rzp)
      .post('/api/v1/orders')
      .set({ ...auth, 'Idempotency-Key': 'to-1' })
      .send({ amount: 7000 });
    routes = { 'POST /v1/orders': new Error('timeout') };
    const res = await request(rzp)
      .post(`/api/v1/orders/${order.body.data.id}/payments`)
      .set({ ...auth, 'Idempotency-Key': 'to-2' })
      .send({ gateway: 'razorpay' });
    expect(res.status).toBeGreaterThanOrEqual(500);
    const created = await Payment.findOne({ merchantId: m.merchantId, gateway: 'razorpay' });
    expect(created?.status).toBe('created');

    // Razorpay did create the order before the connection dropped.
    const orderId = `order_Wire${String(++seq).padStart(8, '0')}`;
    routes = {
      [`GET /v1/orders?receipt=${created?._id}`]: {
        body: {
          items: [{ ...fixture('order_created'), id: orderId, receipt: String(created?._id) }],
        },
      },
    };
    calls = [];
    const gatewayClient = createGatewayClient(loadConfig(ENV), { razorpayFetch: fakeFetch });
    await resolveCreatedPayments({ gatewayClient, olderThanMs: 0 });
    const after = await Payment.findById(created?._id);
    expect([after?.status, after?.gatewayPaymentId]).toEqual(['pending', orderId]);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
});
