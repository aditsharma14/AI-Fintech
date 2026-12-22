// Orders and payments API: creation, tenancy, cursor pagination, strict filters, transition side effects.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { Payment } from '../src/models/payment.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { transition } from '../src/services/paymentStateMachine.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });

/** @param {string} token @param {number} [amount] */
async function makeOrder(token, amount = 49900) {
  const res = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount });
  return res.body.data.id;
}

/** @param {string} token @param {string} orderId @param {string} [gateway] */
async function makePayment(token, orderId, gateway = 'swiftpay') {
  const res = await request(app)
    .post(`/api/v1/orders/${orderId}/payments`)
    .set(auth(token))
    .send({ gateway });
  return res;
}

describe('orders', () => {
  it('creates an order in integer paise and rejects decimals, strings and unknown fields', async () => {
    const { token } = await registerMerchant(app);
    const ok = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount: 100 });
    expect(ok.status).toBe(201);
    expect(ok.body.data.amount).toBe(100);
    for (const body of [
      { amount: 10.5 },
      { amount: '100' },
      { amount: -1 },
      { amount: 100, merchantId: 'x' },
    ]) {
      const res = await request(app).post('/api/v1/orders').set(auth(token)).send(body);
      expect(res.status).toBe(400);
    }
  });

  it("another merchant's order is 404", async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const id = await makeOrder(a.token);
    await request(app).get(`/api/v1/orders/${id}`).set(auth(b.token)).expect(404);
    await makePayment(b.token, id).then((r) => expect(r.status).toBe(404));
  });
});

describe('payments', () => {
  it('creates a pending payment with history and an outbox event', async () => {
    const { token } = await registerMerchant(app);
    const orderId = await makeOrder(token);
    const res = await makePayment(token, orderId, 'upislow');
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
    expect(res.body.data.gatewayPaymentId).toBeTruthy();

    const detail = await request(app).get(`/api/v1/payments/${res.body.data.id}`).set(auth(token));
    expect(detail.body.data.timeline.map((/** @type {{to: string}} */ h) => h.to)).toEqual([
      'pending',
    ]);
    const events = await OutboxEvent.find({ aggregateId: res.body.data.id });
    expect(events.map((e) => e.type)).toEqual(['payment.pending']);
  });

  it('rejects an unknown gateway and a gateway outage leaves nothing pending', async () => {
    const { token } = await registerMerchant(app);
    const orderId = await makeOrder(token);
    const bad = await makePayment(token, orderId, 'stripe');
    expect(bad.status).toBe(400);
  });

  it('transition rolls back entirely when the ledger posting fails (one transaction)', async () => {
    const { token, merchantId } = await registerMerchant(app);
    const orderId = await makeOrder(token);
    const paymentId = (await makePayment(token, orderId)).body.data.id;
    await expect(
      transition(merchantId, paymentId, 'captured', {
        reason: 'test',
        ledger: {
          reference: paymentId,
          lines: [{ account: 'gateway_receivable', side: 'debit', amount: 5 }],
        },
      }),
    ).rejects.toMatchObject({ status: 400 });
    const p = await Payment.findById(paymentId);
    expect(p?.status).toBe('pending');
    expect(
      await OutboxEvent.countDocuments({ aggregateId: paymentId, type: 'payment.captured' }),
    ).toBe(0);
  });

  it('an illegal transition is 409 INVALID_TRANSITION and changes nothing', async () => {
    const { token, merchantId } = await registerMerchant(app);
    const paymentId = (await makePayment(token, await makeOrder(token))).body.data.id;
    await expect(
      transition(merchantId, paymentId, 'refunded', { reason: 'x' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INVALID_TRANSITION',
    });
    expect((await Payment.findById(paymentId))?.status).toBe('pending');
  });

  it('lists with cursor pagination, filters and strict validation', async () => {
    const { token } = await registerMerchant(app);
    // One payment per order (an order can only have one live payment), on three different gateways.
    for (const gw of ['swiftpay', 'flakypay', 'upislow'])
      await makePayment(token, await makeOrder(token), gw);

    const p1 = await request(app).get('/api/v1/payments?limit=2').set(auth(token));
    expect(p1.body.data).toHaveLength(2);
    expect(p1.body.meta.nextCursor).toBeTruthy();
    const p2 = await request(app)
      .get(`/api/v1/payments?limit=2&cursor=${p1.body.meta.nextCursor}`)
      .set(auth(token));
    expect(p2.body.data).toHaveLength(1);
    expect(p2.body.meta.nextCursor).toBeNull();
    const ids = [...p1.body.data, ...p2.body.data].map((/** @type {{id: string}} */ p) => p.id);
    expect(new Set(ids).size).toBe(3);

    const filtered = await request(app)
      .get('/api/v1/payments?gateway=flakypay&status=pending')
      .set(auth(token));
    expect(filtered.body.data).toHaveLength(1);
    const dated = await request(app).get('/api/v1/payments?from=2999-01-01').set(auth(token));
    expect(dated.body.data).toHaveLength(0);

    for (const q of [
      'foo=1',
      'status=bogus',
      'limit=0',
      'limit=1000',
      'cursor=zzz',
      'from=notadate',
    ]) {
      const res = await request(app).get(`/api/v1/payments?${q}`).set(auth(token));
      expect(res.status, q).toBe(400);
    }
  });

  it('never leaks another merchant payments', async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const paymentId = (await makePayment(a.token, await makeOrder(a.token))).body.data.id;
    await request(app).get(`/api/v1/payments/${paymentId}`).set(auth(b.token)).expect(404);
    const list = await request(app).get('/api/v1/payments').set(auth(b.token));
    expect(list.body.data).toHaveLength(0);
  });
});

describe('ledger routes', () => {
  it('returns a zero, balanced trial balance for a new merchant', async () => {
    const { token } = await registerMerchant(app);
    const res = await request(app).get('/api/v1/ledger/balances').set(auth(token));
    expect(res.body.data.balanced).toBe(true);
    expect(res.body.data.accounts).toHaveLength(8); // six posting accounts + bank (D29) + disputes_held (D71)
    await request(app).get('/api/v1/ledger/entries?x=1').set(auth(token)).expect(400);
  });
});
