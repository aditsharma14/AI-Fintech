// Black-box smoke test for a DEPLOYED stack (public API only): health, register, login, authenticated read.
//   DEPLOY_URL=https://example.onrender.com node scripts/deploy-smoke.mjs
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** @param {string} base @param {string} path @param {RequestInit & { token?: string }} [init] */
async function call(base, path, init = {}) {
  const { token, ...rest } = init;
  const res = await fetch(`${base}/api/v1${path}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** @param {string} base @returns {Promise<string[]>} the steps that passed; throws on the first that fails */
export async function runSmoke(base) {
  /** @type {string[]} */
  const passed = [];
  /** @param {string} name @param {boolean} ok @param {unknown} [detail] */
  const check = (name, ok, detail) => {
    if (!ok) throw new Error(`smoke: ${name} failed ${JSON.stringify(detail ?? null)}`);
    passed.push(name);
  };
  const health = await call(base, '/health');
  check('health', health.status === 200, health.status);
  const email = `smoke-${randomUUID().slice(0, 8)}@example.com`;
  const password = `Smoke-${randomUUID()}`;
  const signup = await call(base, '/auth/register', {
    method: 'POST',
    body: JSON.stringify({ merchantName: 'Smoke Co', email, password }),
  });
  check('register', signup.status === 201, signup.status);
  const login = await call(base, '/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  check('login', login.status === 200 && Boolean(login.body?.data?.accessToken), login.status);
  const orders = await call(base, '/orders', { token: login.body.data.accessToken });
  check('authenticated read', orders.status === 200, orders.status);
  const anon = await call(base, '/orders');
  check('anonymous read is refused', anon.status === 401, anon.status);
  return passed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = (process.env.DEPLOY_URL ?? '').replace(/\/$/, '');
  if (!base) {
    console.log('deploy-smoke: DEPLOY_URL not set, skipping');
  } else {
    try {
      console.log(`deploy-smoke: ok (${(await runSmoke(base)).join(', ')})`);
    } catch (e) {
      console.error(String(e instanceof Error ? e.message : e));
      process.exit(1);
    }
  }
}
