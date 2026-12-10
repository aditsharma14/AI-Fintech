// Payment stream client (F3): SSE parsing, reconnect with capped exponential backoff, resume with Last-Event-ID, and when to give up.
import { describe, it, expect, vi } from 'vitest';
import { backoffDelay, connectPaymentStream, parseSse } from '../src/lib/paymentStream.js';

const enc = new TextEncoder();
/** A fetch response whose body yields the given chunks, then ends (or errors). */
const sse = (chunks, { fail = false, status = 200 } = {}) => ({
  ok: status < 400,
  status,
  body: (() => {
    let i = 0;
    return new ReadableStream({
      // Pull-based so queued chunks are read before the error (erroring a controller discards its queue).
      pull(c) {
        if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
        else if (fail) c.error(new Error('network down'));
        else c.close();
      },
    });
  })(),
});
const ready = (resumed = false) => `event: ready\ndata: {"resumed":${resumed}}\n\n`;
const payment = (id, status, eid) =>
  `id: ${eid}\nevent: payment\ndata: {"id":"${id}","status":"${status}","version":2}\n\n`;

describe('parseSse', () => {
  it('splits frames, joins chunks cut mid-frame, and ignores heartbeats', () => {
    const a = parseSse('', ': hb\n\nid: 1\nevent: payment\ndata: {"id":"p"');
    expect(a.frames).toEqual([]);
    const b = parseSse(a.rest, '}\n\nid: 2\nevent: ready\ndata: {}\n\n');
    expect(b.frames).toEqual([
      { id: '1', event: 'payment', data: { id: 'p' } },
      { id: '2', event: 'ready', data: {} },
    ]);
    expect(b.rest).toBe('');
  });
  it('tolerates a frame whose data is not JSON', () => {
    expect(parseSse('', 'event: x\ndata: nope\n\n').frames).toEqual([{ event: 'x', data: null }]);
  });
});

describe('backoffDelay', () => {
  it('doubles up to a cap and applies jitter between half and full', () => {
    const full = (n) => backoffDelay(n, { base: 500, max: 30000, random: () => 1 });
    expect([0, 1, 2, 3].map(full)).toEqual([500, 1000, 2000, 4000]);
    expect(full(20)).toBe(30000);
    expect(backoffDelay(2, { base: 500, max: 30000, random: () => 0 })).toBe(1000);
  });
});

function run(responses, opts = {}) {
  const calls = [];
  const events = [];
  const states = [];
  const delays = [];
  const fetchImpl = vi.fn(async (url, init) => {
    calls.push({ url, headers: init.headers });
    const next = responses.shift();
    if (!next) return new Promise(() => {}); // hang: nothing more to say
    if (next instanceof Error) throw next;
    return next;
  });
  const done = new Promise((resolve) => {
    const handle = connectPaymentStream({
      getToken: opts.getToken ?? (() => 'tok'),
      refresh: opts.refresh,
      onEvent: (e) => {
        events.push(e);
        if (opts.stopAfter && events.length >= opts.stopAfter) handle.close();
      },
      onState: (s) => {
        states.push(s);
        if (s === 'unavailable' || (opts.stopAtState && s === opts.stopAtState)) {
          handle.close();
          resolve();
        }
      },
      fetchImpl,
      sleep: async (ms) => {
        delays.push(ms);
        if (opts.stopAfterDelays && delays.length >= opts.stopAfterDelays) {
          handle.close();
          resolve();
        }
      },
      random: () => 1,
    });
    opts.onHandle?.(handle, resolve);
  });
  return { calls, events, states, delays, done };
}

describe('connectPaymentStream', () => {
  it('sends the token, reports live on ready and passes payment events on', async () => {
    const r = run([sse([ready(), payment('p1', 'captured', 'e1')])], { stopAfterDelays: 1 });
    await r.done;
    expect(r.calls[0].headers.authorization).toBe('Bearer tok');
    expect(r.states.slice(0, 2)).toEqual(['connecting', 'live']);
    expect(r.events).toContainEqual({
      type: 'payment',
      data: { id: 'p1', status: 'captured', version: 2 },
    });
  });

  it('reconnects after the stream drops, resumes from the last event id, and the backoff resets after success', async () => {
    const r = run(
      [
        sse([ready(), payment('p1', 'captured', 'e1')], { fail: true }),
        sse([], { fail: true }),
        sse([], { fail: true }),
        sse([ready(true), payment('p1', 'refunded', 'e2')], { fail: true }),
      ],
      { stopAfterDelays: 4 },
    );
    await r.done;
    expect(r.calls[1].headers['last-event-id']).toBe('e1');
    // a drop after a live connection starts at the base delay (500); consecutive failures double it (1000, 2000); a stream that comes up resets it (500)
    expect(r.delays).toEqual([500, 1000, 2000, 500]);
    expect(r.events.map((e) => e.type)).toEqual(['ready', 'payment', 'ready', 'payment']);
    expect(r.states).toContain('reconnecting');
  });

  it('marks a resumed=false reconnect so the app refetches what it may have missed', async () => {
    const r = run([sse([ready(), payment('p1', 'captured', 'e1')]), sse([ready(false)])], {
      stopAfterDelays: 2,
    });
    await r.done;
    const readies = r.events.filter((e) => e.type === 'ready');
    expect(readies.map((e) => e.data.resumed)).toEqual([false, false]);
    expect(readies[1].reconnect).toBe(true);
  });

  it('refreshes the session on 401 and retries with the new token', async () => {
    let token = 'old';
    const refresh = vi.fn(async () => {
      token = 'new';
      return true;
    });
    const r = run([sse([], { status: 401 }), sse([ready()])], {
      refresh,
      getToken: () => token,
      stopAfterDelays: 2,
    });
    await r.done;
    expect(refresh).toHaveBeenCalledOnce();
    expect(r.calls.map((c) => c.headers.authorization)).toEqual(['Bearer old', 'Bearer new']);
  });

  it('gives up with "unavailable" on a permanent client error and does not retry', async () => {
    const r = run([sse([], { status: 404 })]);
    await r.done;
    expect(r.states.at(-1)).toBe('unavailable');
    expect(r.calls).toHaveLength(1);
    expect(r.delays).toEqual([]);
  });

  it('retries on 429 and 503 like any other failure', async () => {
    const r = run([sse([], { status: 429 }), sse([], { status: 503 }), sse([ready()])], {
      stopAfterDelays: 3,
    });
    await r.done;
    expect(r.calls.length).toBeGreaterThanOrEqual(3);
    expect(r.delays.slice(0, 2)).toEqual([500, 1000]);
  });

  it('survives a thrown fetch (offline) and stops when closed', async () => {
    const r = run([new Error('offline'), sse([ready()])], { stopAfterDelays: 2 });
    await r.done;
    expect(r.states).toContain('reconnecting');
    expect(r.calls.length).toBe(2);
  });
});

describe('connectPaymentStream request', () => {
  it('opts out of the HTTP cache so a second tab is not queued behind the first stream (Firefox)', async () => {
    const fetchImpl = vi.fn(async () => sse([ready()]));
    const h = connectPaymentStream({
      getToken: () => 't',
      onEvent: () => {},
      onState: () => {},
      fetchImpl,
      sleep: () => new Promise(() => {}),
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect(fetchImpl.mock.calls[0][1].cache).toBe('no-store');
    h.close();
  });

  it('calls fetch as a plain function, because the browser fetch throws "Illegal invocation" when called as a method of another object', async () => {
    /** @type {unknown[]} */
    const receivers = [];
    // A non-arrow function sees its receiver: undefined when called plainly, the owning object when called as a method.
    const fetchImpl = vi.fn(async function () {
      receivers.push(this);
      return sse([ready()]);
    });
    const states = [];
    const h = connectPaymentStream({
      getToken: () => 't',
      onEvent: () => {},
      onState: (s) => states.push(s),
      fetchImpl,
      sleep: () => new Promise(() => {}),
    });
    await vi.waitFor(() => expect(states).toContain('live'));
    expect(receivers).toEqual([undefined]);
    h.close();
  });
});
