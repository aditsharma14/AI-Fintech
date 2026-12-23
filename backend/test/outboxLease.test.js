// Failure drill: a worker that stalls past its lease must not be able to overwrite what the worker that took over wrote (D78).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { pendingPayment } from './helpers/webhooks.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** A merchant with an endpoint and exactly the outbox events its payment produced. */
async function merchantWithEvent() {
  const m = await registerMerchant(app);
  await request(app)
    .put('/api/v1/webhook-endpoint')
    .set({ Authorization: `Bearer ${m.token}` })
    .send({ url: 'http://merchant.test/hooks' });
  const payment = await pendingPayment(app, m.token, 1000);
  const event = await OutboxEvent.findOne({ merchantId: m.merchantId, aggregateId: payment.id });
  return String(event?._id);
}

const idOf = (/** @type {RequestInit | undefined} */ init) => JSON.parse(String(init?.body)).id;

describe('a stale worker cannot write after its lease was taken over', () => {
  it('worker A stalls mid-send, worker B takes over and delivers; A then fails and must change nothing', async () => {
    const eventId = await merchantWithEvent();
    let release = () => {};
    const stall = new Promise((r) => (release = () => r(undefined)));
    let aClaimed = () => {};
    const aHasIt = new Promise((r) => (aClaimed = () => r(undefined)));

    // A: the send hangs (a paused VM, a long GC) and then fails. maxAttempts 1 would make A write status "dead".
    const workerA = dispatchOutbox({
      maxAttempts: 1,
      fetchImpl: /** @type {typeof fetch} */ (
        async (_url, init) => {
          if (idOf(init) !== eventId) return new Response('', { status: 200 });
          aClaimed();
          await stall;
          return new Response('', { status: 500 });
        }
      ),
    });
    await aHasIt;

    // Time passes beyond the 60 s lease; B claims the same event and delivers it.
    const later = () => Date.now() + 120_000;
    const b = await dispatchOutbox({
      now: later,
      fetchImpl: /** @type {typeof fetch} */ (async () => new Response('', { status: 200 })),
    });
    expect(b.delivered).toBeGreaterThanOrEqual(1);
    expect((await OutboxEvent.findById(eventId))?.status).toBe('delivered');

    release(); // A wakes up and tries to record its failure
    await workerA;

    const after = await OutboxEvent.findById(eventId).lean();
    expect(after?.status).toBe('delivered'); // not "dead"
    expect(after?.lastError ?? null).toBeNull();
    expect(after?.attempts).toBe(1); // only B's attempt counts
  });

  it('a crash after the send but before recording it re-sends with the same event id (at-least-once, dedupable)', async () => {
    const eventId = await merchantWithEvent();
    /** @type {string[]} */
    const seen = [];
    const crashing = /** @type {typeof fetch} */ (
      async (_url, init) => {
        if (idOf(init) === eventId) {
          seen.push(idOf(init));
          throw new Error('process died after the request left'); // outcome unknown to us
        }
        return new Response('', { status: 200 });
      }
    );
    await dispatchOutbox({ fetchImpl: crashing });
    expect((await OutboxEvent.findById(eventId))?.status).toBe('pending'); // not lost
    await dispatchOutbox({
      now: () => Date.now() + 10_000,
      fetchImpl: /** @type {typeof fetch} */ (
        async (_url, init) => {
          if (idOf(init) === eventId) seen.push(idOf(init));
          return new Response('', { status: 200 });
        }
      ),
    });
    expect((await OutboxEvent.findById(eventId))?.status).toBe('delivered');
    expect(seen).toEqual([eventId, eventId]); // delivered twice, both carrying the same id the receiver can dedupe on
  });
});
