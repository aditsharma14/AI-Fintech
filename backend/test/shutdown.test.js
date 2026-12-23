// Startup fails clearly and shutdown is graceful for the API and the worker scheduler (D76).
import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import mongoose from 'mongoose';
import { spawnSync } from 'node:child_process';
import { connectDb } from '../src/db/connect.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { createScheduler } from '../src/workers/scheduler.js';

afterEach(() => vi.useRealTimers());

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

describe('startup failure is clear and leaks nothing', () => {
  it('an unreachable database fails with a message naming the host, never the password', async () => {
    const err = await connectDb('mongodb://admin:hunter2secret@127.0.0.1:1/x', undefined, {
      serverSelectionTimeoutMS: 400,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/cannot reach mongodb/i);
    expect(err.message).toContain('127.0.0.1:1');
    expect(JSON.stringify(err.message)).not.toContain('hunter2secret');
    expect(String(err.stack)).not.toContain('hunter2secret');
    await mongoose.disconnect().catch(() => {});
  });
});

describe('the real entry points', () => {
  it.each(['src/server.js', 'src/workers/runWorker.js'])(
    '%s exits non-zero with a clear message and no password when Mongo is unreachable',
    (entry) => {
      const r = spawnSync(process.execPath, [entry], {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        timeout: 20000,
        env: {
          ...process.env,
          LOG_LEVEL: 'info',
          MONGO_URL: 'mongodb://admin:hunter2secret@127.0.0.1:1/x',
          MONGO_SERVER_SELECTION_TIMEOUT_MS: '500',
        },
      });
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status).not.toBe(0);
      expect(r.status).not.toBeNull();
      expect(out).toMatch(/cannot reach mongodb at 127\.0\.0\.1:1/i);
      expect(out).not.toContain('hunter2secret');
    },
    30000,
  );
});

describe('graceful shutdown of the API', () => {
  it('lets an in-flight request finish, refuses new ones, then runs closers in order', async () => {
    let release = () => {};
    const gate = new Promise((r) => (release = () => r(undefined)));
    const server = http.createServer(async (_req, res) => {
      await gate;
      res.end('done');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const inflight = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await sleep(50);
    /** @type {string[]} */
    const order = [];
    const done = gracefulShutdown({
      server,
      closers: [async () => void order.push('db'), async () => void order.push('flush')],
      timeoutMs: 3000,
    });
    await sleep(50);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(); // no new connections
    expect(order).toEqual([]); // closers wait for in-flight work
    release();
    expect(await inflight).toBe('done');
    expect(await done).toEqual({ clean: true });
    expect(order).toEqual(['db', 'flush']);
  });

  it('gives up at the deadline instead of hanging, and a second call returns the same result', async () => {
    const server = http.createServer((_req, _res) => {}); // never answers
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const ctl = new AbortController();
    fetch(`http://127.0.0.1:${port}/`, { signal: ctl.signal }).catch(() => {});
    await sleep(50);
    const closer = vi.fn(async () => {});
    const opts = { server, closers: [closer], timeoutMs: 300 };
    const first = gracefulShutdown(opts);
    const second = gracefulShutdown(opts);
    expect(await first).toEqual({ clean: false });
    expect(await second).toEqual({ clean: false });
    expect(closer).toHaveBeenCalledTimes(1); // idempotent
    ctl.abort();
  });
});

describe('worker scheduler', () => {
  it('never overlaps a job with itself and survives a throwing job', async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    let runs = 0;
    const errors = vi.fn();
    const s = createScheduler({ onError: errors });
    s.every(
      'slow',
      async () => {
        active++;
        peak = Math.max(peak, active);
        runs++;
        await new Promise((r) => setTimeout(r, 250));
        active--;
      },
      100,
    );
    s.every(
      'bad',
      async () => {
        throw new Error('boom');
      },
      100,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(peak).toBe(1);
    expect(runs).toBeGreaterThan(1);
    expect(errors).toHaveBeenCalled();
    const stopping = s.stop(5000);
    await vi.advanceTimersByTimeAsync(1000);
    await stopping;
  });

  it('stop() waits for the running job, starts no new one, and reports whether it drained', async () => {
    vi.useFakeTimers();
    let finished = false;
    let started = 0;
    const s = createScheduler({ onError: () => {} });
    s.every(
      'job',
      async () => {
        started++;
        await new Promise((r) => setTimeout(r, 500));
        finished = true;
      },
      100,
    );
    await vi.advanceTimersByTimeAsync(150); // job is mid-run
    const stopping = s.stop(2000);
    await vi.advanceTimersByTimeAsync(600);
    expect(await stopping).toEqual({ drained: true });
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(started).toBe(1); // nothing started after stop
  });

  it('stop() gives up on a stuck job at its deadline', async () => {
    vi.useFakeTimers();
    const s = createScheduler({ onError: () => {} });
    s.every('stuck', () => new Promise(() => {}), 100);
    await vi.advanceTimersByTimeAsync(150);
    const stopping = s.stop(1000);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await stopping).toEqual({ drained: false });
  });
});
