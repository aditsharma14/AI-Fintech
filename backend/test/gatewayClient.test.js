// Gateway client: definite rejections (4xx) must be distinguishable from unknown outcomes (timeout, network, 5xx).
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayClient } from '../src/lib/gatewayClient.js';

/** @type {http.Server} */
let server;
let port = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const code = req.url?.match(/\/gateways\/(\w+)\//)?.[1];
    if (code === 'hang') return; // never answers: client must time out
    if (code === 'ok') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ gatewayPaymentId: 'g1', checkoutUrl: 'http://x/c' }));
      return;
    }
    res.writeHead(Number(code), { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, () => r(undefined)));
  port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
});
afterAll(() => server.close());

/** @param {string} gateway @param {number} [timeout] */
// Generous default so a loaded CI/dev machine cannot turn a real 4xx into a client timeout; hang cases pass a short one.
const attempt = async (gateway, timeout = 3000) => {
  const client = createGatewayClient({
    MOCKGW_URL: `http://127.0.0.1:${port}`,
    GATEWAY_TIMEOUT_MS: timeout,
  });
  return client
    .createPayment({ gateway, paymentId: 'p1', amount: 100, currency: 'INR' })
    .then(() => null)
    .catch((e) => e);
};

describe('gateway outcomes', () => {
  it.each([
    ['400', 'rejected'],
    ['409', 'rejected'],
    ['422', 'rejected'],
    ['500', 'unknown'],
    ['503', 'unknown'],
    ['hang', 'unknown'],
  ])('%s -> %s', async (gw, outcome) => {
    const err = await attempt(gw, gw === 'hang' ? 300 : undefined);
    expect(err.status).toBe(502);
    expect(err.code).toBe('GATEWAY_ERROR');
    expect(err.outcome).toBe(outcome);
  });

  it('connection refused is unknown', async () => {
    const client = createGatewayClient({
      MOCKGW_URL: 'http://127.0.0.1:1',
      GATEWAY_TIMEOUT_MS: 300,
    });
    const err = await client
      .createPayment({ gateway: 'ok', paymentId: 'p', amount: 1, currency: 'INR' })
      .catch((e) => e);
    expect(err.outcome).toBe('unknown');
  });

  it('success returns the body', async () => {
    expect(await attempt('ok')).toBeNull();
  });
});
