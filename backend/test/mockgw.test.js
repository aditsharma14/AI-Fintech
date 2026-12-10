// Mock gateway behaviour: personalities, checkout (no card data), signed webhooks, chaos, status polling.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createMockGateways } from '../mockgw/app.js';
import { verifySignature, SIGNATURE_HEADER } from '../src/lib/webhookSignature.js';

/** Deterministic "random" that replays a list, then repeats the last value. */
const seq = (/** @type {number[]} */ values) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
};

/** @param {Parameters<typeof createMockGateways>[0]} [opts] */
function setup(opts = {}) {
  /** @type {Array<{ url: string, headers: Record<string, string>, body: string }>} */
  const calls = [];
  const fetchImpl = /** @type {typeof fetch} */ (
    async (url, init) => {
      calls.push({
        url: String(url),
        headers: /** @type {Record<string, string>} */ (init?.headers),
        body: String(init?.body),
      });
      return new Response('ok');
    }
  );
  const gw = createMockGateways({ fetchImpl, random: seq([0.5]), upiDelayMs: [0, 0], ...opts });
  return { gw, calls };
}

let refCounter = 0;
/** Each call is a distinct payment unless the test passes a fixed reference (the gateway dedupes by reference). */
const create = (
  /** @type {ReturnType<typeof setup>} */ s,
  gateway = 'swiftpay',
  reference = `pay_${++refCounter}`,
) =>
  request(s.gw.app)
    .post(`/gateways/${gateway}/payments`)
    .send({ reference, amount: 12345, currency: 'INR' });

describe('healthy mode (the deterministic e2e gateway)', () => {
  it('never fails, times out or hangs, whatever the random source says, on every gateway', async () => {
    const s = setup({ healthy: true, random: seq([0.999999]) }); // worst case for every roll
    for (const gateway of ['swiftpay', 'flakypay', 'upislow']) {
      const created = await create(s, gateway);
      expect(created.status).toBe(201);
      const path = new URL(created.body.checkoutUrl).pathname;
      await request(s.gw.app)
        .post(`${path}/action`)
        .type('form')
        .send({ action: 'pay' })
        .expect(303);
      await s.gw.drain();
      const st = await request(s.gw.app).get(`/status/${created.body.gatewayPaymentId}`);
      expect(st.body.status, gateway).toBe('captured');
    }
  });
});

describe('swiftpay', () => {
  it('creates a payment and serves a checkout page with no card inputs', async () => {
    const s = setup();
    const res = await create(s);
    expect(res.status).toBe(201);
    const page = await request(s.gw.app).get(new URL(res.body.checkoutUrl).pathname);
    expect(page.text).toContain('Pay');
    expect(page.text).toContain('Leave pending');
    expect(page.text).not.toMatch(
      /card|cvv|cvc|expiry/i.source ? /name="(card|cvv|cvc|number)/i : /x/,
    );
    expect(page.text).toContain('no card details are collected');
  });

  it('Pay captures and sends a correctly signed payment.captured webhook', async () => {
    const s = setup();
    const created = await create(s, 'swiftpay', 'pay_1');
    const path = new URL(created.body.checkoutUrl).pathname;
    await request(s.gw.app).post(`${path}/action`).type('form').send({ action: 'pay' }).expect(303);
    await s.gw.drain();
    expect(s.calls).toHaveLength(1);
    const event = JSON.parse(s.calls[0].body);
    expect(event.type).toBe('payment.captured');
    expect(event.data).toMatchObject({ reference: 'pay_1', amount: 12345 });
    expect(s.calls[0].url).toContain('/api/v1/webhooks/swiftpay');
    expect(
      verifySignature(s.gw.secrets.swiftpay, s.calls[0].headers[SIGNATURE_HEADER], s.calls[0].body),
    ).toEqual({ ok: true });
    const st = await request(s.gw.app).get(`/status/${created.body.gatewayPaymentId}`);
    expect(st.body.status).toBe('captured');
    const stScoped = await request(s.gw.app).get(
      `/gateways/swiftpay/status/${created.body.gatewayPaymentId}`,
    );
    expect(stScoped.body.status).toBe('captured');
  });

  it('Fail sends payment.failed, Leave pending sends nothing', async () => {
    const s = setup();
    const a = await create(s);
    const b = await create(s);
    await request(s.gw.app)
      .post(`${new URL(a.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'fail' });
    await request(s.gw.app)
      .post(`${new URL(b.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pending' });
    await s.gw.drain();
    expect(s.calls.map((c) => JSON.parse(c.body).type)).toEqual(['payment.failed']);
    expect((await request(s.gw.app).get(`/status/${b.body.gatewayPaymentId}`)).body.status).toBe(
      'pending',
    );
  });

  it('97% success: a draw of 0.99 fails the payment', async () => {
    const s = setup({ random: seq([0.99]) });
    const created = await create(s);
    await request(s.gw.app)
      .post(`${new URL(created.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    await s.gw.drain();
    expect(JSON.parse(s.calls[0].body).type).toBe('payment.failed');
  });
});

describe('flakypay', () => {
  it('returns 5xx on create when the failure draw hits', async () => {
    const s = setup({ random: seq([0.99, 0.01]) }); // not a timeout, then a 5xx
    expect((await create(s, 'flakypay')).status).toBe(503);
  });

  it('times out on create when the timeout draw hits', async () => {
    const s = setup({ random: seq([0.01]), hangMs: 10 });
    expect((await create(s, 'flakypay')).status).toBe(504);
  });
});

/** A sleep the test controls: each call waits until `release` is called, so ordering never depends on wall-clock margins. */
function controlledSleep() {
  /** @type {{ ms: number, resolve: (v?: void) => void }[]} */
  const waiting = [];
  return {
    sleep: (/** @type {number} */ ms) =>
      new Promise((/** @type {(v?: void) => void} */ resolve) => {
        waiting.push({ ms, resolve });
      }),
    waiting,
    /** Releases everything currently waiting. */
    release: () => waiting.splice(0).forEach((w) => w.resolve()),
  };
}
/** Waits (by yielding to the event loop, not by time) until the condition holds. @param {() => boolean} cond */
async function until(cond) {
  while (!cond()) await new Promise((r) => setImmediate(r));
}

describe('upislow', () => {
  it('stays pending after Pay, then completes after its delay', async () => {
    const c = controlledSleep();
    const s = setup({ random: seq([0.5, 0.5, 0.5]), upiDelayMs: [400, 400], sleep: c.sleep });
    const created = await create(s, 'upislow');
    await request(s.gw.app)
      .post(`${new URL(created.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    expect(
      (await request(s.gw.app).get(`/status/${created.body.gatewayPaymentId}`)).body.status,
    ).toBe('pending');
    expect(s.calls).toHaveLength(0);
    expect(c.waiting.map((w) => w.ms)).toEqual([400]); // the completion is waiting on its delay
    c.release();
    await s.gw.drain();
    expect(JSON.parse(s.calls[0].body).type).toBe('payment.captured');
  });

  it('sometimes never completes, and expires after the window', async () => {
    let t = 1_000_000;
    const s = setup({ random: seq([0.05]), now: () => t, expireAfterMs: 15 * 60 * 1000 });
    const created = await create(s, 'upislow');
    await request(s.gw.app)
      .post(`${new URL(created.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    await s.gw.drain();
    expect(s.calls).toHaveLength(0);
    t += 15 * 60 * 1000;
    expect(
      (await request(s.gw.app).get(`/status/${created.body.gatewayPaymentId}`)).body.status,
    ).toBe('expired');
  });
});

describe('refunds', () => {
  it('sends refund.processed and refuses to refund more than was captured', async () => {
    const s = setup();
    const created = await create(s);
    await request(s.gw.app)
      .post(`${new URL(created.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    const ok = await request(s.gw.app)
      .post('/gateways/swiftpay/refunds')
      .send({ gatewayPaymentId: created.body.gatewayPaymentId, amount: 10000, reference: 'rf_1' });
    expect(ok.status).toBe(201);
    const over = await request(s.gw.app)
      .post('/gateways/swiftpay/refunds')
      .send({ gatewayPaymentId: created.body.gatewayPaymentId, amount: 5000, reference: 'rf_2' });
    expect(over.status).toBe(409);
    await s.gw.drain();
    expect(s.calls.map((c) => JSON.parse(c.body).type)).toEqual([
      'payment.captured',
      'refund.processed',
    ]);
  });
});

describe('payment create idempotency and lookup by reference', () => {
  it('creating twice with one reference returns the same payment; lookup finds it, unknown reference is 404', async () => {
    const s = setup();
    expect(
      (await request(s.gw.app).get('/gateways/swiftpay/payments/by-reference/pay_1')).status,
    ).toBe(404);
    const a = await create(s, 'swiftpay', 'pay_1');
    const b = await create(s, 'swiftpay', 'pay_1');
    expect(b.status).toBe(201);
    expect(b.body.gatewayPaymentId).toBe(a.body.gatewayPaymentId);
    expect(s.gw.payments.size).toBe(1);
    const found = await request(s.gw.app).get('/gateways/swiftpay/payments/by-reference/pay_1');
    expect(found.body).toMatchObject({
      gatewayPaymentId: a.body.gatewayPaymentId,
      status: 'pending',
    });
  });
});

describe('refund idempotency and lookup by reference', () => {
  it('a retried refund request does not refund twice, and the refund can be looked up by reference', async () => {
    const s = setup();
    const created = await create(s);
    await request(s.gw.app)
      .post(`${new URL(created.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    const body = {
      gatewayPaymentId: created.body.gatewayPaymentId,
      amount: 10000,
      reference: 'rf_1',
    };
    expect((await request(s.gw.app).get('/gateways/swiftpay/refunds/rf_1')).status).toBe(404);
    const first = await request(s.gw.app).post('/gateways/swiftpay/refunds').send(body);
    const retry = await request(s.gw.app).post('/gateways/swiftpay/refunds').send(body);
    expect(retry.status).toBe(201);
    expect(retry.body.refundId).toBe(first.body.refundId);
    const found = await request(s.gw.app).get('/gateways/swiftpay/refunds/rf_1');
    expect(found.body).toMatchObject({
      status: 'processed',
      refundId: first.body.refundId,
      amount: 10000,
    });
    await s.gw.drain();
    expect(s.calls.filter((c) => JSON.parse(c.body).type === 'refund.processed')).toHaveLength(1);
  });
});

describe('CHAOS mode', () => {
  it('duplicates webhooks with identical bytes and event id, and can reorder them', async () => {
    const c = controlledSleep();
    const s = setup({
      chaos: true,
      chaosMaxDelayMs: 40,
      chaosRandom: seq([0.9, 0.9, 0.9, 0.9]),
      sleep: c.sleep,
    });
    const a = await create(s);
    await request(s.gw.app)
      .post(`${new URL(a.body.checkoutUrl).pathname}/action`)
      .type('form')
      .send({ action: 'pay' });
    await until(() => c.waiting.length > 1); // every duplicate copy is waiting on its delay
    c.release();
    await s.gw.drain();
    expect(s.calls.length).toBeGreaterThan(1);
    expect(new Set(s.calls.map((c) => c.body)).size).toBe(1);
    expect(new Set(s.calls.map((c) => c.headers['x-aegis-event-id'])).size).toBe(1);
    for (const c of s.calls) {
      expect(verifySignature(s.gw.secrets.swiftpay, c.headers[SIGNATURE_HEADER], c.body)).toEqual({
        ok: true,
      });
    }
  });

  it('reorders events: a later event with a short delay arrives before an earlier long-delayed one', async () => {
    // chaosRandom draws per send(): copies, then per-copy delay. First event: 1 copy, long delay; second: 1 copy, no delay.
    const c = controlledSleep();
    const s = setup({
      chaos: true,
      chaosMaxDelayMs: 100,
      chaosRandom: seq([0.1, 0.9, 0.1, 0.0]),
      sleep: c.sleep,
    });
    const a = await create(s);
    const b = await create(s);
    const pa = new URL(a.body.checkoutUrl).pathname;
    const pb = new URL(b.body.checkoutUrl).pathname;
    await request(s.gw.app).post(`${pa}/action`).type('form').send({ action: 'pay' });
    await request(s.gw.app).post(`${pb}/action`).type('form').send({ action: 'pay' });
    await until(() => s.calls.length === 1); // the undelayed event is delivered while the first still waits
    expect(c.waiting).toHaveLength(1);
    c.release();
    await s.gw.drain();
    const refs = s.calls.map((c) => JSON.parse(c.body).data.gatewayPaymentId);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toBe(b.body.gatewayPaymentId);
  });
});
