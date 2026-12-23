// Razorpay adapter contract tests. They run against fixtures that follow the documented API shapes (see each fixture's
// `_source`); the live round trip is scripts/razorpay-e2e.mjs and only runs with RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET.
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  createRazorpayClient,
  verifyRazorpaySignature,
  mapRazorpayEvent,
} from '../src/lib/razorpay.js';

/** @param {string} name */
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/razorpay/${name}.json`, import.meta.url), 'utf8'));

/**
 * A fetch that answers from a route table and records what it was asked.
 * @param {Record<string, { status?: number, body?: unknown } | Error>} routes keyed by "METHOD /path?query"
 */
function fakeFetch(routes) {
  /** @type {Array<{ method: string, url: URL, headers: Record<string, string>, body: any }>} */
  const calls = [];
  /** @type {typeof fetch} */
  const impl = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url,
      headers: /** @type {any} */ (init.headers),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const route = routes[`${method} ${url.pathname}${url.search}`];
    if (!route) throw new Error(`unexpected request ${method} ${url.pathname}${url.search}`);
    if (route instanceof Error) throw route;
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 });
  };
  return { impl, calls };
}

const client = (/** @type {ReturnType<typeof fakeFetch>} */ f) =>
  createRazorpayClient({
    keyId: 'rzp_test_key',
    keySecret: 'test_secret_value',
    fetchImpl: f.impl,
    timeoutMs: 1000,
  });
const outcomeOf = (/** @type {Promise<unknown>} */ p) =>
  p.then(
    () => 'resolved',
    (e) => e.outcome,
  );

describe('createPayment', () => {
  it('creates an order whose receipt is our payment id, authenticates with Basic auth, and returns the order id as the gateway payment id', async () => {
    const f = fakeFetch({ 'POST /v1/orders': { body: fixture('order_created') } });
    const out = await client(f).createPayment({
      gateway: 'razorpay',
      paymentId: 'pay_syn_1',
      amount: 49900,
      currency: 'INR',
    });
    expect(out.gatewayPaymentId).toBe('order_Syn0000000001');
    expect(out.checkoutUrl).toContain('order_Syn0000000001');
    expect(f.calls[0].body).toEqual({ amount: 49900, currency: 'INR', receipt: 'pay_syn_1' });
    expect(f.calls[0].headers.authorization).toBe(
      `Basic ${Buffer.from('rzp_test_key:test_secret_value').toString('base64')}`,
    );
  });

  it('a receipt longer than Razorpay allows (40 characters) is refused before any request is made', async () => {
    const f = fakeFetch({});
    expect(
      await outcomeOf(
        client(f).createPayment({
          gateway: 'razorpay',
          paymentId: 'x'.repeat(41),
          amount: 100,
          currency: 'INR',
        }),
      ),
    ).toBe('rejected');
    expect(f.calls).toHaveLength(0);
  });

  it('a 4xx is a definite rejection (nothing happened), a 5xx, 429, timeout, network error and garbage body are unknown', async () => {
    const input = { gateway: 'razorpay', paymentId: 'p1', amount: 100, currency: 'INR' };
    const cases = /** @type {Array<[string, any, string]>} */ ([
      ['400', { status: 400, body: fixture('error_bad_request') }, 'rejected'],
      ['401', { status: 401, body: {} }, 'rejected'],
      ['429', { status: 429, body: {} }, 'unknown'],
      ['500', { status: 500, body: {} }, 'unknown'],
      ['502', { status: 502, body: {} }, 'unknown'],
      ['network', new Error('ECONNRESET'), 'unknown'],
    ]);
    for (const [name, route, expected] of cases) {
      expect(
        await outcomeOf(client(fakeFetch({ 'POST /v1/orders': route })).createPayment(input)),
        name,
      ).toBe(expected);
    }
    const garbage = /** @type {typeof fetch} */ (
      async () => new Response('<html>oops</html>', { status: 200 })
    );
    expect(
      await outcomeOf(
        createRazorpayClient({ keyId: 'k', keySecret: 's', fetchImpl: garbage }).createPayment(
          input,
        ),
      ),
    ).toBe('unknown');
  });

  it('never puts the key secret in an error', async () => {
    const f = fakeFetch({ 'POST /v1/orders': { status: 400, body: fixture('error_bad_request') } });
    const err = await client(f)
      .createPayment({ gateway: 'razorpay', paymentId: 'p1', amount: 1, currency: 'INR' })
      .catch((e) => e);
    expect(JSON.stringify(err)).not.toContain('test_secret_value');
    expect(String(err.stack)).not.toContain('test_secret_value');
  });
});

describe('getStatus', () => {
  const status = async (/** @type {string} */ payments) => {
    const f = fakeFetch({
      'GET /v1/orders/order_Syn0000000001/payments': { body: fixture(payments) },
    });
    return (await client(f).getStatus('razorpay', 'order_Syn0000000001')).status;
  };
  it('captured when any payment on the order is captured, even after an earlier failed attempt', async () => {
    expect(await status('order_payments_captured')).toBe('captured');
  });
  it('pending while only failed attempts, authorised-not-captured payments or nothing exist (the customer can still retry)', async () => {
    expect(await status('order_payments_failed_only')).toBe('pending');
    expect(await status('order_payments_authorized')).toBe('pending');
    expect(await status('order_payments_empty')).toBe('pending');
  });
  it('an unknown payment status from Razorpay is an unknown outcome, never a guess', async () => {
    const body = {
      entity: 'collection',
      count: 1,
      items: [{ id: 'pay_x', status: 'teleported', order_id: 'order_Syn0000000001' }],
    };
    const f = fakeFetch({ 'GET /v1/orders/order_Syn0000000001/payments': { body } });
    expect(await outcomeOf(client(f).getStatus('razorpay', 'order_Syn0000000001'))).toBe('unknown');
  });
});

describe('findPayment', () => {
  it('finds an order by receipt', async () => {
    const f = fakeFetch({
      'GET /v1/orders?receipt=pay_syn_1': { body: fixture('orders_by_receipt') },
    });
    expect(
      await client(f).findPayment({ gateway: 'razorpay', reference: 'pay_syn_1' }),
    ).toMatchObject({ status: 'found', gatewayPaymentId: 'order_Syn0000000001' });
  });
  it('no order with that receipt is not_found (an answer, not an error)', async () => {
    const f = fakeFetch({
      'GET /v1/orders?receipt=nope': { body: fixture('orders_by_receipt_empty') },
    });
    expect(await client(f).findPayment({ gateway: 'razorpay', reference: 'nope' })).toEqual({
      status: 'not_found',
    });
  });
});

describe('refunds', () => {
  it('refunds the captured payment of the order, with our reference as the receipt', async () => {
    const f = fakeFetch({
      'GET /v1/orders/order_Syn0000000001/payments': { body: fixture('order_payments_captured') },
      'POST /v1/payments/pay_Syn000000002/refund': { body: fixture('refund_created') },
    });
    const out = await client(f).createRefund({
      gateway: 'razorpay',
      gatewayPaymentId: 'order_Syn0000000001',
      amount: 10000,
      reference: 'ref_syn_1',
    });
    expect(out).toEqual({ refundId: 'rfnd_Syn000000001' });
    expect(f.calls[1].body).toEqual({ amount: 10000, receipt: 'ref_syn_1' });
  });

  it('an order with no captured payment cannot be refunded: a definite rejection, no refund request sent', async () => {
    const f = fakeFetch({
      'GET /v1/orders/order_Syn0000000001/payments': {
        body: fixture('order_payments_failed_only'),
      },
    });
    expect(
      await outcomeOf(
        client(f).createRefund({
          gateway: 'razorpay',
          gatewayPaymentId: 'order_Syn0000000001',
          amount: 1,
          reference: 'r',
        }),
      ),
    ).toBe('rejected');
    expect(f.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('looks a refund up by receipt among recent refunds', async () => {
    const f = fakeFetch({ 'GET /v1/refunds?count=100': { body: fixture('refunds_list') } });
    expect(
      await client(f).getRefundStatus({ gateway: 'razorpay', reference: 'ref_syn_1' }),
    ).toEqual({
      status: 'processed',
      refundId: 'rfnd_Syn000000001',
      amount: 10000,
      currency: 'INR',
    });
    expect(
      await client(f).getRefundStatus({ gateway: 'razorpay', reference: 'never-sent' }),
    ).toEqual({ status: 'not_found' });
  });

  it('a refund that Razorpay lists as pending or failed is not reported as processed', async () => {
    const body = {
      entity: 'collection',
      items: [
        { id: 'rfnd_p', receipt: 'ref_p', status: 'pending' },
        { id: 'rfnd_f', receipt: 'ref_f', status: 'failed' },
      ],
    };
    const f = fakeFetch({ 'GET /v1/refunds?count=100': { body } });
    expect(
      await outcomeOf(client(f).getRefundStatus({ gateway: 'razorpay', reference: 'ref_p' })),
    ).toBe('unknown');
    expect(
      await outcomeOf(client(f).getRefundStatus({ gateway: 'razorpay', reference: 'ref_f' })),
    ).toBe('unknown');
  });
});

describe('webhook signature', () => {
  const secret = 'whsec_test_value';
  const raw = JSON.stringify(fixture('webhook_payment_captured'));
  const sign = (/** @type {string} */ body, s = secret) =>
    createHmac('sha256', s).update(body).digest('hex');

  it('accepts the HMAC-SHA256 hex of the raw body', () => {
    expect(verifyRazorpaySignature(secret, sign(raw), raw)).toEqual({ ok: true });
  });
  it('rejects a missing, malformed, wrong-secret or tampered signature with a reason', () => {
    expect(verifyRazorpaySignature(secret, undefined, raw)).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(verifyRazorpaySignature(secret, 'not-hex', raw)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verifyRazorpaySignature(secret, sign(raw, 'other'), raw)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verifyRazorpaySignature(secret, sign(raw), raw.replace('49900', '1'))).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });
  it('accepts either of two secrets while one is being rotated', () => {
    expect(verifyRazorpaySignature(['new_secret', secret], sign(raw), raw)).toEqual({ ok: true });
  });
});

describe('event mapping', () => {
  it('payment.captured and payment.failed carry the order id as the gateway payment id and the amount', () => {
    expect(mapRazorpayEvent('evt_1', fixture('webhook_payment_captured'))).toEqual({
      id: 'evt_1',
      type: 'payment.captured',
      data: { gatewayPaymentId: 'order_Syn0000000001', amount: 49900, currency: 'INR' },
    });
    expect(mapRazorpayEvent('evt_2', fixture('webhook_payment_failed'))).toMatchObject({
      type: 'payment.failed',
      data: { gatewayPaymentId: 'order_Syn0000000001' },
    });
  });
  it('refund.processed carries the refund id, our receipt as the reference, and the order id of its payment', () => {
    expect(mapRazorpayEvent('evt_3', fixture('webhook_refund_processed'))).toEqual({
      id: 'evt_3',
      type: 'refund.processed',
      data: {
        gatewayPaymentId: 'order_Syn0000000001',
        refundId: 'rfnd_Syn000000001',
        reference: 'ref_syn_1',
        amount: 10000,
        currency: 'INR',
      },
    });
  });
  it('events we do not act on, or that lack what we need, map to null', () => {
    expect(mapRazorpayEvent('evt_4', fixture('webhook_order_paid'))).toBeNull();
    expect(mapRazorpayEvent('evt_5', { event: 'payment.captured', payload: {} })).toBeNull();
    expect(mapRazorpayEvent('evt_6', null)).toBeNull();
  });
});
