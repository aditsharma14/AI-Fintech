// Test harness: connects to the shared replica set with a unique database per test file.
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { fakeGateway } from './fakeGateway.js';
import { createOutboxMailer } from '../../src/lib/mailer.js';
import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { connectDb, disconnectDb } from '../../src/db/connect.js';

/** @param {import('../../src/lib/gatewayClient.js').GatewayClient} [gatewayClient] */
export async function startTestApp(gatewayClient = fakeGateway()) {
  const url = process.env.TEST_MONGO_URL;
  if (!url) throw new Error('TEST_MONGO_URL missing: globalSetup did not run');
  await connectDb(url, `t_${randomUUID().replaceAll('-', '')}`, { applyValidator: true });
  const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4' });
  const mailer = createOutboxMailer();
  return { app: createApp(config, { gatewayClient, mailer }), config, mailer };
}

export async function stopTestApp() {
  await mongoose.connection.dropDatabase();
  await disconnectDb();
}

/**
 * Says what a failed call answered (status, error code, message, Retry-After) instead of failing later on a null body. The API sends no
 * request id, so there is none to print.
 * @param {{ status: number, body?: any, headers: Record<string, unknown> }} res @param {string} what
 */
export function assertAnswered(res, what) {
  if (res.body?.data) return;
  const retry = res.headers['retry-after']
    ? `, Retry-After ${String(res.headers['retry-after'])}`
    : '';
  throw new Error(
    `${what} failed: HTTP ${res.status}, code ${res.body?.error?.code ?? 'none'}, "${res.body?.error?.message ?? JSON.stringify(res.body)}"${retry}`,
  );
}

/** Registers a merchant and returns its token, so tests can focus on what they verify. */
export async function registerMerchant(
  /** @type {import('express').Express} */ app,
  /** @type {string} */ email = `u${randomUUID()}@example.com`,
) {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ merchantName: 'Acme', email, password: 'correct-horse-1' });
  assertAnswered(res, 'register');
  return {
    token: /** @type {string} */ (res.body.data.accessToken),
    merchantId: /** @type {string} */ (res.body.data.user.merchantId),
    email,
    cookie: setCookies(res),
  };
}

/** Normalises the Set-Cookie header (string or array depending on typings) to an array. */
export function setCookies(/** @type {{headers: Record<string, unknown>}} */ res) {
  return /** @type {string[]} */ ([]).concat(
    /** @type {string[]} */ (res.headers['set-cookie'] ?? []),
  );
}
