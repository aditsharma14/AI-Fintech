// Outbox dispatcher + merchant webhook API: signed delivery, backoff retries, dead-letter, redelivery, tenancy.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { WebhookDelivery } from '../src/models/webhookDelivery.js';
import { dispatchOutbox, backoffMs } from '../src/workers/outboxDispatcher.js';
import { verifySignature, SIGNATURE_HEADER } from '../src/lib/webhookSignature.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** A scripted merchant server: answers with the given statuses in order (last repeats), records requests. */
function merchantServer(/** @type {Array<number | 'throw'>} */ script) {
  /** @type {Array<{ body: string, headers: Record<string, string> }>} */
  const requests = [];
  let i = 0;
  const fetchImpl = /** @type {typeof fetch} */ (
    async (_url, init) => {
      requests.push({
        body: String(init?.body),
        headers: /** @type {Record<string, string>} */ (init?.headers),
      });
      const step = script[Math.min(i++, script.length - 1)];
      if (step === 'throw') throw new Error('connect ECONNREFUSED');
      return new Response('', { status: step });
    }
  );
  return { fetchImpl, requests };
}

/** Merchant with an endpoint configured and one outbox event (payment.pending) queued. */
async function merchantWithEvent() {
  const m = await registerMerchant(app);
  const set = await request(app)
    .put('/api/v1/webhook-endpoint')
    .set(auth(m.token))
    .send({ url: 'http://merchant.test/hooks' });
  const payment = await pendingPayment(app, m.token, 1000);
  const event = await OutboxEvent.findOne({ merchantId: m.merchantId, aggregateId: payment.id });
  return {
    ...m,
    secret: /** @type {string} */ (set.body.data.secret),
    payment,
    eventId: String(event?._id),
  };
}

describe('dispatchOutbox', () => {
  it('delivers a signed event and logs the attempt', async () => {
    const m = await merchantWithEvent();
    const srv = merchantServer([200]);
    const summary = await dispatchOutbox({ fetchImpl: srv.fetchImpl });
    expect(summary.delivered).toBeGreaterThanOrEqual(1);
    const mine = srv.requests.find((r) => JSON.parse(r.body).id === m.eventId);
    expect(mine).toBeTruthy();
    expect(JSON.parse(mine?.body ?? '{}')).toMatchObject({
      type: 'payment.pending',
      data: { paymentId: m.payment.id },
    });
    expect(verifySignature(m.secret, mine?.headers[SIGNATURE_HEADER], mine?.body ?? '')).toEqual({
      ok: true,
    });
    expect((await OutboxEvent.findById(m.eventId))?.status).toBe('delivered');
    const log = await WebhookDelivery.find({ outboxEventId: m.eventId });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ ok: true, statusCode: 200, attempt: 1 });
  });

  it('retries with exponential backoff until the merchant recovers', async () => {
    const m = await merchantWithEvent();
    let t = Date.now();
    const srv = merchantServer([500, 'throw', 200]);
    const run = () =>
      dispatchOutbox({ fetchImpl: srv.fetchImpl, now: () => t, baseDelayMs: 1000, maxAttempts: 5 });
    const load = async () => {
      const e = await OutboxEvent.findById(m.eventId);
      return {
        status: e?.status,
        attempts: e?.attempts,
        lastError: e?.lastError,
        nextAt: e?.nextAttemptAt.getTime(),
      };
    };

    await run();
    expect(await load()).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 500' });
    expect((await load()).nextAt).toBe(t + 1000);

    await run(); // too early: nothing is due yet
    expect((await load()).attempts).toBe(1);

    t += 1000;
    await run();
    const second = await load();
    expect(second.attempts).toBe(2);
    expect(second.lastError).toContain('ECONNREFUSED');
    expect(second.nextAt).toBe(t + 2000); // doubled

    t += 2000;
    await run();
    expect(await load()).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(
      (await WebhookDelivery.find({ outboxEventId: m.eventId }).sort({ attempt: 1 })).map(
        (d) => d.ok,
      ),
    ).toEqual([false, false, true]);
  });

  it('moves an event to the dead-letter state after the maximum attempts', async () => {
    const m = await merchantWithEvent();
    let t = Date.now();
    const srv = merchantServer([503]);
    for (let i = 0; i < 4; i++) {
      await dispatchOutbox({
        fetchImpl: srv.fetchImpl,
        now: () => t,
        baseDelayMs: 10,
        maxAttempts: 3,
      });
      t += 10_000;
    }
    const e = await OutboxEvent.findById(m.eventId);
    expect([e?.status, e?.attempts]).toEqual(['dead', 3]);
    expect(await WebhookDelivery.countDocuments({ outboxEventId: m.eventId })).toBe(3); // dead = no more attempts
  });

  it('skips events for merchants without an endpoint', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 1000);
    await dispatchOutbox({ fetchImpl: merchantServer([200]).fetchImpl });
    expect((await OutboxEvent.findOne({ aggregateId: payment.id }))?.status).toBe('skipped');
  });

  it('two dispatchers running at once never send the same event twice', async () => {
    const m = await merchantWithEvent();
    const srv = merchantServer([200]);
    await Promise.all([
      dispatchOutbox({ fetchImpl: srv.fetchImpl }),
      dispatchOutbox({ fetchImpl: srv.fetchImpl }),
    ]);
    expect(srv.requests.filter((r) => JSON.parse(r.body).id === m.eventId)).toHaveLength(1);
  });

  it('backoff doubles and is capped at one hour', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 5000))).toEqual([5000, 10000, 20000, 40000]);
    expect(backoffMs(30, 5000)).toBe(3_600_000);
  });

  it('end to end: a gateway capture webhook produces a payment.captured delivery', async () => {
    const m = await merchantWithEvent();
    await postWebhook(app, 'swiftpay', capturedEvent(m.payment));
    const srv = merchantServer([200]);
    await dispatchOutbox({ fetchImpl: srv.fetchImpl });
    const types = srv.requests
      .map((r) => JSON.parse(r.body))
      .filter((b) => b.data.paymentId === m.payment.id)
      .map((b) => b.type);
    expect(types.sort()).toEqual(['payment.captured', 'payment.pending']);
  });
});

describe('merchant webhook API', () => {
  it('shows the secret once, then only its prefix; rotating returns a new one', async () => {
    const m = await registerMerchant(app);
    const first = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(auth(m.token))
      .send({ url: 'https://shop.example/hook' });
    expect(first.body.data.secret).toMatch(/^whsec_/);
    const again = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(auth(m.token))
      .send({ url: 'https://shop.example/hook2' });
    expect(again.body.data.secret).toBeNull();
    const got = await request(app).get('/api/v1/webhook-endpoint').set(auth(m.token));
    expect(JSON.stringify(got.body)).not.toContain(first.body.data.secret);
    const rotated = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set(auth(m.token))
      .send({ url: 'https://shop.example/hook2', rotateSecret: true });
    expect(rotated.body.data.secret).toMatch(/^whsec_/);
    expect(rotated.body.data.secret).not.toBe(first.body.data.secret);
  });

  it('rejects non-http URLs and unauthenticated access', async () => {
    const m = await registerMerchant(app);
    expect(
      (
        await request(app)
          .put('/api/v1/webhook-endpoint')
          .set(auth(m.token))
          .send({ url: 'ftp://x.example' })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).put('/api/v1/webhook-endpoint').set(auth(m.token)).send({ url: 'nope' }))
        .status,
    ).toBe(400);
    expect((await request(app).get('/api/v1/webhook-endpoint')).status).toBe(401);
  });

  it('lists deliveries with filters, shows the attempt log, redelivers dead events, hides other merchants', async () => {
    const m = await merchantWithEvent();
    const other = await registerMerchant(app);
    let t = Date.now();
    const srv = merchantServer([500]);
    for (let i = 0; i < 3; i++) {
      await dispatchOutbox({
        fetchImpl: srv.fetchImpl,
        now: () => t,
        baseDelayMs: 10,
        maxAttempts: 2,
      });
      t += 10_000;
    }
    const dead = await request(app)
      .get('/api/v1/webhook-deliveries?status=dead')
      .set(auth(m.token));
    expect(dead.body.data.map((/** @type {{id: string}} */ d) => d.id)).toContain(m.eventId);
    const detail = await request(app)
      .get(`/api/v1/webhook-deliveries/${m.eventId}`)
      .set(auth(m.token));
    expect(detail.body.data.attemptLog).toHaveLength(2);
    expect(detail.body.data.attemptLog[0]).toMatchObject({ ok: false, statusCode: 500 });
    expect(
      (await request(app).get('/api/v1/webhook-deliveries?bogus=1').set(auth(m.token))).status,
    ).toBe(400);

    expect(
      (await request(app).get(`/api/v1/webhook-deliveries/${m.eventId}`).set(auth(other.token)))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/v1/webhook-deliveries/${m.eventId}/redeliver`)
          .set(auth(other.token))
      ).status,
    ).toBe(404);

    const re = await request(app)
      .post(`/api/v1/webhook-deliveries/${m.eventId}/redeliver`)
      .set(auth(m.token));
    expect(re.body.data.status).toBe('pending');
    await dispatchOutbox({ fetchImpl: merchantServer([200]).fetchImpl });
    expect((await OutboxEvent.findById(m.eventId))?.status).toBe('delivered');
    expect(
      (
        await request(app)
          .post(`/api/v1/webhook-deliveries/${m.eventId}/redeliver`)
          .set(auth(m.token))
      ).status,
    ).toBe(400);
  });

  it('unknown routes under /api/v1 are still 404, not 401', async () => {
    expect((await request(app).get('/api/v1/definitely-missing')).status).toBe(404);
  });
});
