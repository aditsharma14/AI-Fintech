// The mock gateway's status answer carries amount and currency, so the poller can check a capture against our payment.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createMockGateways } from '../mockgw/app.js';

describe('mock gateway status', () => {
  it('reports the amount and currency the payment was created with', async () => {
    const gw = createMockGateways({
      fetchImpl: /** @type {typeof fetch} */ (async () => new Response('ok')),
      upiDelayMs: [0, 0],
    });
    const created = await request(gw.app)
      .post('/gateways/swiftpay/payments')
      .send({ reference: 'ref_cur_1', amount: 4200, currency: 'INR' });
    const st = await request(gw.app).get(`/status/${created.body.gatewayPaymentId}`);
    expect(st.body).toMatchObject({ amount: 4200, currency: 'INR' });
  });
});
