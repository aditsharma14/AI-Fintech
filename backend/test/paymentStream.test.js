// Real-time payment status (F3): an authenticated SSE stream per merchant, fed by a Mongo change stream so it sees changes made by any process.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';
import { Payment } from '../src/models/payment.js';
import { openStreams } from '../src/routes/paymentStream.js';

/** @type {import('../src/config.js').Config} */
let config;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let base;
/** @type {import('express').Express} */
let app;

beforeAll(async () => {
  ({ config } = await startTestApp());
  config = { ...config, SSE_HEARTBEAT_MS: 40, SSE_MAX_STREAMS_PER_MERCHANT: 2 };
  app = createApp(config, { gatewayClient: fakeGateway() });
  await new Promise((r) => {
    server = app.listen(0, () => r(undefined));
  });
  base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/api/v1`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await stopTestApp();
});

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** Opens the stream and returns a reader of parsed frames: { event, data, id } or { comment }. */
async function openStream(
  /** @type {string} */ token,
  /** @type {Record<string,string>} */ extra = {},
) {
  const ctl = new AbortController();
  const res = await fetch(`${base}/payments/stream`, {
    headers: { ...auth(token), ...extra },
    signal: ctl.signal,
  });
  const reader = res.body?.getReader();
  const dec = new TextDecoder();
  let buf = '';
  /** @returns {Promise<{ event?: string, data?: any, id?: string, comment?: string } | null>} */
  async function next() {
    while (!buf.includes('\n\n')) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) return null;
      buf += dec.decode(chunk.value, { stream: true });
    }
    const i = buf.indexOf('\n\n');
    const raw = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (raw.startsWith(':')) return { comment: raw.slice(1).trim() };
    const f = /** @type {Record<string, string>} */ ({});
    for (const line of raw.split('\n')) {
      const [k, ...v] = line.split(': ');
      f[k] = v.join(': ');
    }
    return { event: f.event, id: f.id, data: f.data ? JSON.parse(f.data) : undefined };
  }
  /** Next real event, skipping heartbeats. */
  async function nextEvent() {
    for (;;) {
      const f = await next();
      if (!f || !('comment' in f)) return f;
    }
  }
  return { status: res.status, headers: res.headers, next, nextEvent, close: () => ctl.abort() };
}

async function merchantWithPayment() {
  const m = await registerMerchant(app);
  const order = await request(app).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
  const pay = await request(app)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(m.token))
    .send({ gateway: 'swiftpay' });
  return { m, paymentId: /** @type {string} */ (pay.body.data.id) };
}

describe('GET /api/v1/payments/stream', () => {
  it('requires authentication', async () => {
    const res = await fetch(`${base}/payments/stream`);
    expect(res.status).toBe(401);
  });

  it('is an event stream that sends a ready event and heartbeats', async () => {
    const { m } = await merchantWithPayment();
    const s = await openStream(m.token);
    expect(s.status).toBe(200);
    expect(s.headers.get('content-type')).toContain('text/event-stream');
    expect(s.headers.get('cache-control')).toContain('no-store'); // Firefox serialises same-URL requests on a cache entry
    expect((await s.next())?.event).toBe('ready');
    expect((await s.next())?.comment).toBe('hb');
    s.close();
  });

  it("delivers this merchant's status changes, with an id, and nothing else", async () => {
    const mine = await merchantWithPayment();
    const other = await merchantWithPayment();
    const before = /** @type {any} */ (await Payment.findById(mine.paymentId).lean()).version;
    const s = await openStream(mine.m.token);
    await s.nextEvent(); // ready
    await Payment.updateOne(
      { _id: other.paymentId },
      { $set: { status: 'captured' }, $inc: { version: 1 } },
    );
    await Payment.updateOne(
      { _id: mine.paymentId },
      { $set: { status: 'captured' }, $inc: { version: 1 } },
    );
    const ev = await s.nextEvent();
    expect(ev?.event).toBe('payment');
    expect(ev?.data).toEqual({ id: mine.paymentId, status: 'captured', version: before + 1 });
    expect(ev?.id).toBeTruthy();
    s.close();
  });

  it('never misses a change made right after ready, even when the change stream attaches late', async () => {
    // The driver opens the server-side cursor asynchronously, after the first listener is added. Delaying the
    // listeners reproduces a slow CI box: without a pinned start time the update below happens before the cursor exists.
    const realWatch = Payment.watch.bind(Payment);
    const spy = vi.spyOn(Payment, 'watch').mockImplementation((...args) => {
      const cs = realWatch(...args);
      const on = cs.on.bind(cs);
      /** @type {any} */ (cs).on = (
        /** @type {string} */ ev,
        /** @type {(...a: any[]) => void} */ fn,
      ) => {
        setTimeout(() => on(ev, fn), 400);
        return cs;
      };
      return cs;
    });
    try {
      const mine = await merchantWithPayment();
      const s = await openStream(mine.m.token);
      await s.nextEvent(); // ready
      await Payment.updateOne(
        { _id: mine.paymentId },
        { $set: { status: 'captured' }, $inc: { version: 1 } },
      );
      expect((await s.nextEvent())?.data.status).toBe('captured');
      s.close();
    } finally {
      spy.mockRestore();
    }
  }, 5000);

  it('ignores changes that are not status changes', async () => {
    const mine = await merchantWithPayment();
    const s = await openStream(mine.m.token);
    await s.nextEvent();
    await Payment.updateOne({ _id: mine.paymentId }, { $set: { riskScore: 0.5 } });
    await Payment.updateOne(
      { _id: mine.paymentId },
      { $set: { status: 'failed' }, $inc: { version: 1 } },
    );
    expect((await s.nextEvent())?.data.status).toBe('failed');
    s.close();
  });

  it('resumes after Last-Event-ID so a reconnect misses nothing', async () => {
    const mine = await merchantWithPayment();
    const first = await openStream(mine.m.token);
    await first.nextEvent();
    await Payment.updateOne(
      { _id: mine.paymentId },
      { $set: { status: 'captured' }, $inc: { version: 1 } },
    );
    const seen = await first.nextEvent();
    first.close();
    // The change happens while no client is connected.
    await Payment.updateOne(
      { _id: mine.paymentId },
      { $set: { status: 'refunded' }, $inc: { version: 1 } },
    );
    const second = await openStream(mine.m.token, {
      'Last-Event-ID': /** @type {string} */ (seen?.id),
    });
    const ready = await second.nextEvent();
    expect(ready?.event).toBe('ready');
    expect(ready?.data.resumed).toBe(true);
    expect((await second.nextEvent())?.data.status).toBe('refunded');
    second.close();
  });

  it("resumes from another merchant's Last-Event-ID without leaking that merchant's changes", async () => {
    const a = await merchantWithPayment();
    const b = await merchantWithPayment();
    const sa = await openStream(a.m.token);
    await sa.nextEvent(); // ready
    await Payment.updateOne(
      { _id: a.paymentId },
      { $set: { status: 'captured' }, $inc: { version: 1 } },
    );
    const aEvent = await sa.nextEvent();
    sa.close();
    // B presents A's token. Mongo refuses it for B's filtered stream, so the server answers with a reset and goes live from "ready".
    const sb = await openStream(b.m.token, { 'Last-Event-ID': /** @type {string} */ (aEvent?.id) });
    expect((await sb.nextEvent())?.data.resumed).toBe(true);
    await Payment.updateOne(
      { _id: a.paymentId },
      { $set: { status: 'refunded' }, $inc: { version: 1 } },
    );
    await Payment.updateOne(
      { _id: b.paymentId },
      { $set: { status: 'captured' }, $inc: { version: 1 } },
    );
    // B's own event is the sync point: A's change was written first, so it would have arrived before it.
    /** @type {Array<{ event?: string, data?: any }>} */
    const frames = [];
    do {
      const f = await sb.nextEvent();
      if (!f) break;
      frames.push(f);
    } while (frames[frames.length - 1].event !== 'payment');
    sb.close();
    const payments = frames.filter((f) => f.event === 'payment');
    expect(payments.map((f) => f.data.id)).toEqual([b.paymentId]);
    expect(JSON.stringify(frames)).not.toContain(a.paymentId);
  });

  it('answers a garbage Last-Event-ID with a reset instead of failing', async () => {
    const mine = await merchantWithPayment();
    const s = await openStream(mine.m.token, { 'Last-Event-ID': 'not-a-token' });
    const ready = await s.nextEvent();
    expect(ready?.event).toBe('ready');
    expect(ready?.data.resumed).toBe(false);
    s.close();
  });

  it('caps concurrent streams per merchant', async () => {
    const mine = await merchantWithPayment();
    const a = await openStream(mine.m.token);
    const b = await openStream(mine.m.token);
    const c = await fetch(`${base}/payments/stream`, { headers: auth(mine.m.token) });
    expect(c.status).toBe(429);
    await c.body?.cancel();
    a.close();
    b.close();
    // Closing the sockets frees the slots (the server learns of it asynchronously, so wait for the condition, not for a time).
    await vi.waitFor(() => expect(openStreams(mine.m.merchantId)).toBe(0));
    const d = await openStream(mine.m.token);
    expect(d.status).toBe(200);
    d.close();
  });
});
