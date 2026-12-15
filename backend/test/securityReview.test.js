// One test per mitigation named in docs/security/review-2026-12.md (SSE, deploy pipeline, Razorpay adapter).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { createApp } from '../src/app.js';

const root = new URL('../../', import.meta.url);
const read = (/** @type {string} */ p) => readFileSync(new URL(p, root), 'utf8');

/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let base;
/** @type {import('express').Express} */
let app;

beforeAll(async () => {
  const { config } = await startTestApp();
  app = createApp(
    { ...config, SSE_HEARTBEAT_MS: 40, SSE_MAX_AGE_MS: 400 },
    { gatewayClient: fakeGateway() },
  );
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

/** Reads the stream until `until(text)` is true or the server ends it; returns what arrived and whether it ended. */
async function collect(
  /** @type {string} */ token,
  /** @type {Record<string,string>} */ extra,
  /** @type {(text: string) => boolean} */ until,
  /** @type {(seen: () => string) => Promise<void>} */ during = async () => {},
) {
  const ctl = new AbortController();
  const res = await fetch(`${base}/payments/stream`, {
    headers: { ...auth(token), ...extra },
    signal: ctl.signal,
  });
  const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (res.body?.getReader());
  const dec = new TextDecoder();
  let text = '';
  let ended = false;
  const pump = (async () => {
    for (;;) {
      const c = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (c.done) {
        ended = true;
        return;
      }
      text += dec.decode(c.value, { stream: true });
    }
  })();
  while (!text.includes('event: ready')) await new Promise((r) => setTimeout(r, 10));
  await during(() => text);
  const t0 = Date.now();
  while (!ended && !until(text) && Date.now() - t0 < 2000)
    await new Promise((r) => setTimeout(r, 20));
  ctl.abort();
  await pump;
  return { text, ended };
}

async function merchantWithPayment() {
  const m = await registerMerchant(app);
  const order = await request(app).post('/api/v1/orders').set(auth(m.token)).send({ amount: 7000 });
  const pay = await request(app)
    .post(`/api/v1/orders/${order.body.data.id}/payments`)
    .set(auth(m.token))
    .send({ gateway: 'swiftpay' });
  return { m, id: /** @type {string} */ (pay.body.data.id) };
}

describe('S12 SSE: stale sessions (cross-tenant delivery is covered in paymentStream.test.js)', () => {
  it('closes the stream after SSE_MAX_AGE_MS, so a revoked session cannot keep listening forever', async () => {
    const { m } = await merchantWithPayment();
    const t0 = Date.now();
    const r = await collect(m.token, {}, () => false);
    expect(r.ended).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('S12 deploy pipeline', () => {
  const yml = (/** @type {string} */ f) => read(`.github/workflows/${f}`);
  const workflows = readdirSync(new URL('.github/workflows/', root)).filter((f) =>
    f.endsWith('.yml'),
  );

  it('render.yaml never carries a secret value: every secret-like key is sync:false', () => {
    const lines = read('render.yaml')
      .split('\n')
      .filter((l) => /key:\s*\w+/.test(l));
    const secretLike = lines.filter((l) => /SECRET|TOKEN|PASSWORD|MONGO_URL|KEY/.test(l));
    expect(secretLike.length).toBeGreaterThan(3);
    for (const l of secretLike) expect(l, l).toMatch(/sync:\s*false/);
  });

  it('no workflow echoes a secret or enables shell tracing', () => {
    for (const f of workflows) {
      const text = yml(f);
      expect(text, f).not.toMatch(/echo[^\n]*\$\{\{\s*secrets\./);
      expect(text, f).not.toMatch(/set -x|set -o xtrace/);
    }
  });

  it('secrets reach deploy steps only through env, never interpolated into a command line', () => {
    const run = yml('deploy.yml')
      .split('\n')
      .filter((l) => /^\s+(run:|-\s+run:)/.test(l) || /curl/.test(l));
    for (const l of run) expect(l).not.toMatch(/\$\{\{\s*secrets\./);
  });

  it('every workflow that commits or writes declares explicit permissions', () => {
    for (const f of workflows) {
      const text = yml(f);
      if (/git push|git commit/.test(text)) expect(text, f).toMatch(/^permissions:/m);
    }
  });

  it('workflows trigger on push or schedule, never on pull_request_target', () => {
    for (const f of workflows) expect(yml(f), f).not.toMatch(/pull_request_target/);
  });
});

describe('S12 Razorpay adapter', () => {
  it('recorded fixtures contain no key id or secret', () => {
    const dir = new URL('backend/test/fixtures/razorpay/', root);
    for (const f of readdirSync(dir)) {
      expect(readFileSync(new URL(f, dir), 'utf8'), f).not.toMatch(/rzp_(live|test)_[A-Za-z0-9]+/);
    }
  });

  it('the e2e script refuses a live key before making any request, and never prints it', () => {
    const r = spawnSync(process.execPath, ['scripts/razorpay-e2e.mjs'], {
      cwd: new URL('.', root),
      env: {
        ...process.env,
        RAZORPAY_KEY_ID: 'rzp_live_abcdefgh',
        RAZORPAY_KEY_SECRET: 'topsecret',
      },
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refusing');
    expect(r.stdout + r.stderr).not.toMatch(/rzp_live_abcdefgh|topsecret/);
  });
});
