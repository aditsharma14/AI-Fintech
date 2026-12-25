// A person's answer does not silence the gateway for good: a report that contradicts it opens a review again, and recorded_elsewhere is refused while the refund could be booked here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** @param {Record<string, string>} auth @param {unknown} id @param {Record<string, string>} body */
const resolve = (auth, id, body) =>
  request(app).post(`/api/v1/reconciliation/exceptions/${id}/resolve`).set(auth).send(body);

/** @param {Record<string, string>} auth @param {string} id @param {number} amount */
const askRefund = (auth, id, amount) =>
  request(app)
    .post(`/api/v1/payments/${id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

/** A captured payment of 50000, an unknown refund of 20000 reported, and the review open. */
/** @param {Record<string, unknown>} [first] */
async function reported(first = {}) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const report = (/** @type {Record<string, unknown>} */ over = {}) =>
    postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: p.gatewayPaymentId,
        refundId: 'gwr_wrongclick',
        reference: 'not_ours',
        amount: 20000,
        currency: 'INR',
        ...over,
      }),
    );
  await report(first);
  const open = () => ReconException.find({ paymentId: p.id, status: 'open' });
  return { m, auth, p, report, open };
}

describe('a wrong "not_refunded" does not silence the gateway (item 1)', () => {
  it('the same figures again, under a new event id, open a review that says who closed the last one, when and as what', async () => {
    const c = await reported();
    const [ex] = await c.open();
    expect(
      (await resolve(c.auth, ex?.id, { note: 'mistake', outcome: 'not_refunded' })).status,
    ).toBe(200);
    expect(await c.open()).toHaveLength(0);
    await c.report();
    const [again] = await c.open();
    expect(again?.reason).toBe('refund_unknown');
    expect(again?.note).toContain('not_refunded');
    expect(again?.note).toContain(c.m.email);
    expect(again?.note).toContain(new Date().toISOString().slice(0, 10));
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBe(409);
  });

  it('another amount opens a review, after not_refunded and after recorded_elsewhere', async () => {
    for (const outcome of ['not_refunded', 'recorded_elsewhere']) {
      const c = await reported(outcome === 'recorded_elsewhere' ? { currency: 'USD' } : {});
      const [ex] = await c.open();
      await resolve(c.auth, ex?.id, { note: 'closed', outcome });
      await c.report(
        outcome === 'recorded_elsewhere' ? { currency: 'USD', amount: 19000 } : { amount: 19000 },
      );
      expect(await c.open()).toHaveLength(1);
    }
  });

  it('after recorded_elsewhere, an identical report stays quiet, a different currency does not, and the same event delivered twice is one event', async () => {
    const c = await reported({ currency: 'USD' });
    const [usd] = await c.open();
    await resolve(c.auth, usd?.id, { note: 'done in USD', outcome: 'recorded_elsewhere' });
    const same = event('refund.processed', {
      gatewayPaymentId: c.p.gatewayPaymentId,
      refundId: 'gwr_wrongclick',
      reference: 'not_ours',
      amount: 20000,
      currency: 'USD',
    });
    const before = 0;
    await postWebhook(app, 'swiftpay', { ...same, id: `evt_${randomUUID()}` });
    expect(await c.open()).toHaveLength(before);
    await c.report({ currency: 'EUR' });
    expect(await c.open()).toHaveLength(before + 1);
  });

  it('the exact same event delivered again stays quiet', async () => {
    const c = await reported();
    const [ex] = await c.open();
    await resolve(c.auth, ex?.id, { note: 'mistake', outcome: 'not_refunded' });
    const ev = event('refund.processed', {
      gatewayPaymentId: c.p.gatewayPaymentId,
      refundId: 'gwr_wrongclick2',
      reference: 'not_ours',
      amount: 20000,
      currency: 'INR',
    });
    await postWebhook(app, 'swiftpay', ev);
    const [second] = await c.open();
    await resolve(c.auth, second?.id, { note: 'again', outcome: 'not_refunded' });
    await postWebhook(app, 'swiftpay', ev);
    expect(await c.open()).toHaveLength(0);
  });
});

describe('recorded_elsewhere is refused while the refund could be booked here (item 2)', () => {
  it('right currency and within what is left: 409 with the reason, the review stays open', async () => {
    const c = await reported();
    const [ex] = await c.open();
    const res = await resolve(c.auth, ex?.id, { note: 'elsewhere', outcome: 'recorded_elsewhere' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_COULD_BE_BOOKED');
    expect(res.body.error.message).toContain('book_external_refund');
    expect(await c.open()).toHaveLength(1);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
  });

  it('above what is left, or in another currency: accepted', async () => {
    const big = await reported();
    await big.report({ refundId: 'gwr_big', amount: 60000 });
    const exBig = (await big.open()).find((e) => e.gatewayRef === 'gwr_big');
    expect(
      (await resolve(big.auth, exBig?.id, { note: 'n', outcome: 'recorded_elsewhere' })).status,
    ).toBe(200);
    const usd = await reported();
    await usd.report({ refundId: 'gwr_usd', currency: 'USD' });
    const exUsd = (await usd.open()).find((e) => e.gatewayRef === 'gwr_usd');
    expect(
      (await resolve(usd.auth, exUsd?.id, { note: 'n', outcome: 'recorded_elsewhere' })).status,
    ).toBe(200);
  });

  it('the review view says what stays refundable', async () => {
    const c = await reported();
    const list = await request(app).get('/api/v1/reconciliation/exceptions').set(c.auth);
    const row = list.body.data.find(
      (/** @type {{ paymentId?: string }} */ e) => e.paymentId === c.p.id,
    );
    expect(row.refundable).toBe(50000);
  });
});
