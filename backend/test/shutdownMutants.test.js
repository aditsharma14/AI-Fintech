// Pins the shutdown and scheduler details a unit test must see: default closers, failing and hanging closers, timers cleaned up, in-flight bookkeeping.
import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { createScheduler } from '../src/workers/scheduler.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const listen = async () => {
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  return server;
};

describe('gracefulShutdown details', () => {
  it('is clean with no closers at all (the default is an empty list)', async () => {
    expect(await gracefulShutdown({ server: await listen() })).toEqual({ clean: true });
  });

  it('is not clean when a closer throws, but later closers still run', async () => {
    const after = vi.fn(async () => {});
    const result = await gracefulShutdown({
      server: await listen(),
      closers: [
        async () => {
          throw new Error('db is gone');
        },
        after,
      ],
    });
    expect(result).toEqual({ clean: false });
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('abandons a closer that never returns once the deadline passes', async () => {
    const started = Date.now();
    const result = await gracefulShutdown({
      server: await listen(),
      closers: [() => new Promise(() => {})],
      timeoutMs: 200,
    });
    expect(result).toEqual({ clean: false });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('cuts connections that are still open at the deadline', async () => {
    const server = http.createServer(() => {}); // never answers
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const cut = fetch(`http://127.0.0.1:${port}/`).then(
      () => 'answered',
      () => 'cut',
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(await gracefulShutdown({ server, timeoutMs: 150 })).toEqual({ clean: false });
    expect(await cut).toBe('cut'); // without closeAllConnections the request would hang
  });

  it('stops sweeping idle connections and clears its deadline timer once finished', async () => {
    const server = await listen();
    const sweeps = vi.spyOn(server, 'closeIdleConnections');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    await gracefulShutdown({ server });
    const callsAtEnd = sweeps.mock.calls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(sweeps.mock.calls.length).toBe(callsAtEnd);
    expect(cleared).toHaveBeenCalled();
  });
});

describe('scheduler details', () => {
  it('forgets a finished job and leaves no timers behind after stop()', async () => {
    vi.useFakeTimers();
    const s = createScheduler({ onError: () => {} });
    s.every('quick', async () => {}, 100);
    await vi.advanceTimersByTimeAsync(350);
    expect(s.inFlight()).toBe(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const stopping = s.stop(1000);
    await vi.advanceTimersByTimeAsync(10);
    expect(await stopping).toEqual({ drained: true });
    expect(vi.getTimerCount()).toBe(0); // the job timers and the stop deadline are all gone
  });

  it('tracks a running job and reports not drained when it outlives the deadline', async () => {
    vi.useFakeTimers();
    const s = createScheduler({ onError: () => {} });
    s.every('stuck', () => new Promise(() => {}), 100);
    await vi.advanceTimersByTimeAsync(150);
    expect(s.inFlight()).toBe(1);
    const stopping = s.stop(500);
    await vi.advanceTimersByTimeAsync(600);
    expect(await stopping).toEqual({ drained: false });
  });

  it('does not run a job registered after stop()', async () => {
    vi.useFakeTimers();
    const job = vi.fn(async () => {});
    const s = createScheduler({ onError: () => {} });
    await s.stop(10);
    s.every('late', job, 50);
    await vi.advanceTimersByTimeAsync(500);
    expect(job).not.toHaveBeenCalled();
  });
});
