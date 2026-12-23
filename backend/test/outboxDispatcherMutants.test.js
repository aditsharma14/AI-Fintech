// Pins the dispatcher's request shape, success range, backoff, outcome labels, attempt log and batch size.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp } from './helpers/testApp.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { WebhookDelivery } from '../src/models/webhookDelivery.js';
import * as outboxRepo from '../src/repositories/outboxRepo.js';
import { upsertEndpoint } from '../src/repositories/webhookEndpointRepo.js';
import { SIGNATURE_HEADER, signHeader } from '../src/lib/webhookSignature.js';
import {
  dispatchOutbox,
  backoffMs,
  activeSecrets,
  newEndpointSecret,
} from '../src/workers/outboxDispatcher.js';

beforeAll(async () => {
  await startTestApp();
});
afterAll(stopTestApp);
beforeEach(() => OutboxEvent.updateMany({ status: 'pending' }, { $set: { status: 'skipped' } }));
afterEach(() => vi.restoreAllMocks());

/** A merchant, optionally with an endpoint, and one due event. */
async function setup({ endpoint = true, attempts = 0 } = {}) {
  const merchantId = String(new mongoose.Types.ObjectId());
  if (endpoint) {
    await upsertEndpoint(merchantId, {
      url: 'http://merchant.test/h',
      secret: 'whsec_unit_secret',
    });
  }
  const event = await OutboxEvent.create({
    merchantId,
    type: 'payment.captured',
    aggregateId: 'p1',
    payload: { amount: 100 },
    attempts,
  });
  return { merchantId, id: String(event._id) };
}
const reply = (/** @type {number} */ status) => async () => new Response('', { status });
const asFetch = (/** @type {unknown} */ f) => /** @type {typeof fetch} */ (f);

describe('pure helpers', () => {
  it('backs off exponentially from the base and caps at one hour', () => {
    expect(backoffMs(1, 5000)).toBe(5000);
    expect(backoffMs(2, 5000)).toBe(10000);
    expect(backoffMs(4, 5000)).toBe(40000);
    expect(backoffMs(30, 5000)).toBe(3_600_000);
  });

  it('signs with the previous secret too, but only strictly before its overlap ends', () => {
    const at = new Date(1_000_000);
    const e = { secret: 'new', previousSecret: 'old', previousSecretExpiresAt: at };
    expect(activeSecrets(e, 999_999)).toEqual(['new', 'old']);
    expect(activeSecrets(e, 1_000_000)).toEqual(['new']);
    expect(activeSecrets({ secret: 'new', previousSecret: 'old' }, 0)).toEqual(['new']);
    expect(activeSecrets({ secret: 'new', previousSecretExpiresAt: at }, 0)).toEqual(['new']);
  });

  it('mints a whsec_ secret with 24 random characters', () => {
    const s = newEndpointSecret();
    expect(s).toMatch(/^whsec_[A-Za-z0-9_-]{24,}$/);
    expect(newEndpointSecret()).not.toBe(s);
  });
});

describe('the request', () => {
  it('is a signed JSON POST that never follows redirects, carrying the event id', async () => {
    const { id } = await setup();
    /** @type {{ url: string, init: RequestInit } | undefined} */
    let seen;
    await dispatchOutbox({
      fetchImpl: asFetch(async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        if (JSON.parse(String(init.body)).id === id) seen = { url, init };
        return new Response('', { status: 200 });
      }),
    });
    const init = /** @type {RequestInit} */ (seen?.init);
    expect(seen?.url).toBe('http://merchant.test/h');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    const headers = /** @type {Record<string, string>} */ (init.headers);
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-aegis-event-id']).toBe(id);
    const t = /^t=(\d+)/.exec(headers[SIGNATURE_HEADER])?.[1];
    expect(headers[SIGNATURE_HEADER]).toBe(
      signHeader(['whsec_unit_secret'], String(init.body), Number(t) * 1000),
    );
  });
});

describe('outcomes', () => {
  it.each([
    [200, 'delivered'],
    [299, 'delivered'],
    [199, 'retried'],
    [300, 'retried'],
    [500, 'retried'],
  ])('HTTP %i is %s', async (status, label) => {
    await setup();
    const summary = await dispatchOutbox({ fetchImpl: asFetch(reply(status)) });
    expect(summary[/** @type {'delivered' | 'retried'} */ (label)]).toBe(1);
  });

  it('records the attempt with a sane duration, and HTTP text as the failure reason', async () => {
    const { merchantId, id } = await setup();
    await dispatchOutbox({ fetchImpl: asFetch(reply(503)) });
    const event = await OutboxEvent.findById(id).lean();
    expect(event?.lastError).toBe('HTTP 503');
    expect(event?.status).toBe('pending');
    const [attempt] = await WebhookDelivery.find({ merchantId, outboxEventId: id }).lean();
    expect(attempt.statusCode).toBe(503);
    expect(attempt.durationMs).toBeGreaterThanOrEqual(0);
    expect(attempt.durationMs).toBeLessThan(5000);
  });

  it('schedules the retry after the exponential delay from the injected clock', async () => {
    const { id } = await setup({ attempts: 2 });
    const now = Date.now();
    await dispatchOutbox({ fetchImpl: asFetch(reply(500)), now: () => now, baseDelayMs: 1000 });
    const event = await OutboxEvent.findById(id).lean();
    expect(event?.nextAttemptAt?.getTime()).toBe(now + 4000); // third attempt: 1000 * 2^2
  });

  it('dead-letters at the attempt limit with the reason', async () => {
    const { id } = await setup({ attempts: 5 });
    const summary = await dispatchOutbox({ fetchImpl: asFetch(reply(500)) });
    expect(summary.dead).toBe(1);
    expect(await OutboxEvent.findById(id).lean()).toMatchObject({
      status: 'dead',
      lastError: 'HTTP 500',
    });
  });

  it('keeps a network error message (cut to 200 characters), or a fixed text for a non-Error', async () => {
    const { merchantId, id } = await setup();
    await dispatchOutbox({
      fetchImpl: asFetch(async () => {
        throw new Error('x'.repeat(500));
      }),
    });
    const first = await WebhookDelivery.findOne({ merchantId, outboxEventId: id }).lean();
    expect(first?.error).toBe('x'.repeat(200));
    expect((await OutboxEvent.findById(id).lean())?.lastError).toBe('x'.repeat(200));

    const other = await setup();
    await dispatchOutbox({
      fetchImpl: asFetch(async () => {
        throw 'boom';
      }),
    });
    const second = await WebhookDelivery.findOne({
      merchantId: other.merchantId,
      outboxEventId: other.id,
    }).lean();
    expect(second?.error).toBe('request failed');
    expect(second?.durationMs).toBeLessThan(5000);
  });

  it('skips an event whose merchant has no endpoint, and says why', async () => {
    const { id } = await setup({ endpoint: false });
    const summary = await dispatchOutbox({ fetchImpl: asFetch(reply(200)) });
    expect(summary.skipped).toBe(1);
    expect(await OutboxEvent.findById(id).lean()).toMatchObject({
      status: 'skipped',
      lastError: 'no webhook endpoint configured',
    });
  });

  it('reports "lost" for every outcome when another worker took the claim', async () => {
    vi.spyOn(outboxRepo, 'finishClaimed').mockResolvedValue(false);
    await setup({ endpoint: false });
    await setup();
    await setup({ attempts: 5 });
    await setup();
    const results = [];
    results.push(await dispatchOutbox({ fetchImpl: asFetch(reply(200)) })); // skipped + delivered + ...
    const lost = results.reduce((n, r) => n + r.lost, 0);
    const other = results.reduce((n, r) => n + r.delivered + r.retried + r.dead + r.skipped, 0);
    expect(other).toBe(0);
    expect(lost).toBeGreaterThanOrEqual(4);
  });

  it('lost holds for the failing paths too (retry and dead-letter)', async () => {
    vi.spyOn(outboxRepo, 'finishClaimed').mockResolvedValue(false);
    await setup();
    await setup({ attempts: 5 });
    const summary = await dispatchOutbox({ fetchImpl: asFetch(reply(500)) });
    expect(summary).toMatchObject({ delivered: 0, retried: 0, dead: 0, skipped: 0, lost: 2 });
  });
});

describe('batching', () => {
  it('handles at most `batch` events per pass', async () => {
    await setup();
    await setup();
    await setup();
    const first = await dispatchOutbox({ batch: 2, fetchImpl: asFetch(reply(200)) });
    expect(first.delivered).toBe(2);
    const rest = await dispatchOutbox({ batch: 2, fetchImpl: asFetch(reply(200)) });
    expect(rest.delivered).toBe(1);
  });
});
