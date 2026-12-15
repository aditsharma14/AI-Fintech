// What the gateway and reconciliation clients send, and how every kind of answer maps to an outcome, with fetch replaced.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayClient } from '../src/lib/gatewayClient.js';
import { createReconClient } from '../src/lib/reconClient.js';

const config = { MOCKGW_URL: 'http://gw.test', GATEWAY_TIMEOUT_MS: 500 };
afterEach(() => vi.restoreAllMocks());

/** @param {Response | Error} answer */
function stub(answer) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    if (answer instanceof Error) throw answer;
    return answer.clone();
  });
}
const json = (/** @type {unknown} */ body, status = 200) =>
  new Response(JSON.stringify(body), { status });
/** @param {Promise<unknown>} p */
const outcome = async (p) =>
  /** @type {any} */ (
    await p.then(
      () => null,
      (e) => e,
    )
  ).outcome;

describe('gateway client requests', () => {
  it('sends each call to its URL with the right method, JSON body and content type', async () => {
    const f = stub(json({ ok: 1 }));
    const gw = createGatewayClient(config);
    await gw.createPayment({ gateway: 'swiftpay', paymentId: 'p1', amount: 500, currency: 'INR' });
    await gw.createRefund({
      gateway: 'swiftpay',
      gatewayPaymentId: 'g1',
      amount: 200,
      reference: 'r1',
    });
    await gw.getStatus('swiftpay', 'g/1');
    const calls = f.mock.calls.map(([url, init]) => [url, init?.method, init?.body]);
    expect(calls).toEqual([
      [
        'http://gw.test/gateways/swiftpay/payments',
        'POST',
        JSON.stringify({ reference: 'p1', amount: 500, currency: 'INR' }),
      ],
      [
        'http://gw.test/gateways/swiftpay/refunds',
        'POST',
        JSON.stringify({ gatewayPaymentId: 'g1', amount: 200, reference: 'r1' }),
      ],
      ['http://gw.test/gateways/swiftpay/status/g%2F1', undefined, undefined],
    ]);
    for (const [, init] of f.mock.calls)
      expect(/** @type {Record<string, string>} */ (init?.headers ?? {})['content-type']).toBe(
        'application/json',
      );
    expect(f.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('looks payments and refunds up by an encoded reference and treats 404 as an answer', async () => {
    const f = stub(json({}, 404));
    const gw = createGatewayClient(config);
    expect(await gw.findPayment({ gateway: 'upislow', reference: 'a b' })).toEqual({
      status: 'not_found',
    });
    expect(await gw.getRefundStatus({ gateway: 'upislow', reference: 'r/1' })).toEqual({
      status: 'not_found',
    });
    expect(f.mock.calls.map(([u]) => u)).toEqual([
      'http://gw.test/gateways/upislow/payments/by-reference/a%20b',
      'http://gw.test/gateways/upislow/refunds/r%2F1',
    ]);
  });
});

describe('gateway client outcomes', () => {
  it('a 404 where it is not an answer is a definite rejection, like any other 4xx', async () => {
    const gw = createGatewayClient(config);
    for (const status of [400, 404, 422, 499]) {
      stub(json({}, status));
      expect(await outcome(gw.getStatus('swiftpay', 'g1'))).toBe('rejected');
    }
  });
  it('5xx, a dropped connection and a body that is not JSON are all unknown, never rejected', async () => {
    const gw = createGatewayClient(config);
    for (const status of [500, 502, 503]) {
      stub(json({}, status));
      expect(await outcome(gw.getStatus('swiftpay', 'g1'))).toBe('unknown');
    }
    stub(new TypeError('fetch failed'));
    expect(await outcome(gw.getStatus('swiftpay', 'g1'))).toBe('unknown');
    stub(new Response('<html>', { status: 200 }));
    expect(await outcome(gw.getStatus('swiftpay', 'g1'))).toBe('unknown');
  });
  it('3xx is not success: it is unknown', async () => {
    stub(new Response(null, { status: 302 }));
    expect(await outcome(createGatewayClient(config).getStatus('swiftpay', 'g1'))).toBe('unknown');
  });
});

describe('reconciliation client', () => {
  it('fetches the settlement file and the bank statement for a gateway and day', async () => {
    const f = stub(json({ rows: [] }));
    const rc = createReconClient(config);
    expect(await rc.getSettlementFile({ gateway: 'swiftpay', date: '2026-12-01' })).toEqual({
      rows: [],
    });
    expect(await rc.getBankStatement({ gateway: 'swiftpay', date: '2026-12-01' })).toEqual({
      rows: [],
    });
    expect(f.mock.calls.map(([u]) => u)).toEqual([
      'http://gw.test/gateways/swiftpay/settlement?date=2026-12-01',
      'http://gw.test/gateways/swiftpay/bank-statement?date=2026-12-01',
    ]);
    expect(f.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
  it('a failing source is an error that says the status', async () => {
    stub(json({}, 503));
    await expect(
      createReconClient(config).getSettlementFile({ gateway: 'swiftpay', date: 'd' }),
    ).rejects.toThrow('reconciliation source responded 503');
  });
});
