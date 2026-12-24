// One gateway refund id is booked once, whoever books it (webhook, resolver or person), and every review has a truthful way to close (audit round 6, batch A).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { getBalances } from '../src/services/ledgerService.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** @param {Record<string, string>} auth @param {string} id @param {number} [amount] */
const askRefund = (auth, id, amount = 20000) =>
  request(app)
    .post(`/api/v1/payments/${id}/refunds`)
    .set(auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

/** @param {Record<string, string>} auth @param {unknown} id @param {Record<string, string>} body */
const resolve = (auth, id, body) =>
  request(app).post(`/api/v1/reconciliation/exceptions/${id}/resolve`).set(auth).send(body);

const sweep = () => resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });

/** @param {number} [amount] */
async function capturedPayment(amount = 50000) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, auth, p };
}

/** @param {{ gatewayPaymentId: string }} p @param {Record<string, unknown>} over */
const refundEvent = (p, over) =>
  event('refund.processed', {
    gatewayPaymentId: p.gatewayPaymentId,
    amount: 20000,
    currency: 'INR',
    ...over,
  });

/** A refund of ours the gateway really made but never answered, then the gateway's event under an unknown reference. */
async function madeButUnanswered(amount = 50000) {
  const c = await capturedPayment(amount);
  gateway.setRefundMode('timeout_after_processing');
  await askRefund(c.auth, c.p.id, 20000);
  gateway.setRefundMode('ok');
  const own = await Refund.findOne({ paymentId: c.p.id });
  const gwId = `gwr_${String(own?._id)}`;
  await postWebhook(
    app,
    'swiftpay',
    refundEvent(c.p, { refundId: gwId, reference: `unknown_${randomUUID()}` }),
  );
  const ex = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_unknown' });
  return { ...c, own, gwId, ex };
}

/** @param {{ p: { id: string }, m: { merchantId: string }, gwId: string }} c */
async function expectBookedOnce(c) {
  const booked = await Refund.find({ paymentId: c.p.id, gatewayRefundId: c.gwId });
  expect(booked).toHaveLength(1);
  expect(booked[0]?.status).toBe('processed');
  expect(await Payment.findById(c.p.id)).toMatchObject({
    refundedAmount: 20000,
    refundPending: 0,
    status: 'partially_refunded',
  });
  const books = await getBalances(c.m.merchantId);
  expect(books.balanced).toBe(true);
  expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
  expect(await ReconException.countDocuments({ paymentId: c.p.id, status: 'open' })).toBe(0);
}

describe('one gateway refund id, booked once (item 1)', () => {
  it('a person books it first, then the resolver finds it on our own request: our request ends, nothing is booked twice', async () => {
    const c = await madeButUnanswered();
    const res = await resolve(c.auth, c.ex?.id, { note: 'seen', outcome: 'book_external_refund' });
    expect(res.status).toBe(200);
    await sweep();
    await expectBookedOnce(c);
    const own = await Refund.findById(c.own?._id);
    expect(own?.status).toBe('failed');
    expect(own?.gatewayRefundId).toBeUndefined();
    expect(String(own?.duplicateOf)).toBe(
      String((await Refund.findOne({ paymentId: c.p.id, gatewayRefundId: c.gwId }))?._id),
    );
  });

  it('the resolver settles our request first: the review closes by itself and cannot book it again', async () => {
    const c = await madeButUnanswered();
    await sweep();
    await expectBookedOnce(c);
    expect((await Refund.findById(c.own?._id))?.status).toBe('processed');
    expect((await ReconException.findById(c.ex?._id))?.status).toBe('resolved');
    const again = await resolve(c.auth, c.ex?.id, { note: 'x', outcome: 'book_external_refund' });
    expect(again.status).toBe(404);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(1);
  });

  it('both at once: exactly one booking, the books balance, nothing is left pending', async () => {
    const c = await madeButUnanswered();
    const [res] = await Promise.all([
      resolve(c.auth, c.ex?.id, { note: 'now', outcome: 'book_external_refund' }),
      sweep(),
    ]);
    expect([200, 404, 409]).toContain(res.status);
    await sweep();
    expect(await Refund.countDocuments({ paymentId: c.p.id, gatewayRefundId: c.gwId })).toBe(1);
    expect((await Payment.findById(c.p.id))?.refundedAmount).toBe(20000);
    expect((await Payment.findById(c.p.id))?.refundPending).toBe(0);
    const books = await getBalances(c.m.merchantId);
    expect(books.balanced).toBe(true);
    expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
  });

  it('the webhook path is guarded too: our request answered with an id that is already booked ends without a second booking', async () => {
    const c = await madeButUnanswered();
    await resolve(c.auth, c.ex?.id, { note: 'seen', outcome: 'book_external_refund' });
    await postWebhook(
      app,
      'swiftpay',
      refundEvent(c.p, { refundId: c.gwId, reference: String(c.own?._id) }),
    );
    await expectBookedOnce(c);
  });

  it('the database refuses a second refund with the same gateway id, whoever writes it', async () => {
    const c = await capturedPayment();
    const make = () =>
      Refund.create({
        merchantId: c.m.merchantId,
        paymentId: c.p.id,
        amount: 100,
        status: 'processed',
        gateway: 'swiftpay',
        gatewayRefundId: 'gwr_unique_once',
      });
    await make();
    await expect(make()).rejects.toMatchObject({ code: 11000 });
  });
});

describe('the unique index is built only after duplicates are reported, never deleted', () => {
  it('lists the duplicates, keeps every row, and builds nothing while they exist', async () => {
    const { upgradeRefundIdIndex } = await import('../src/db/refundIdIndex.js');
    const c = await capturedPayment();
    await Refund.collection.dropIndex('merchantId_1_gateway_1_gatewayRefundId_1').catch(() => {});
    const row = {
      merchantId: new (await import('mongoose')).default.Types.ObjectId(c.m.merchantId),
      paymentId: new (await import('mongoose')).default.Types.ObjectId(c.p.id),
      amount: 100,
      status: 'processed',
      gateway: 'swiftpay',
      gatewayRefundId: 'gwr_legacy_twice',
    };
    await Refund.collection.insertMany([{ ...row }, { ...row }]);
    const report = await upgradeRefundIdIndex();
    expect(report.built).toBe(false);
    expect(report.duplicates).toEqual([
      expect.objectContaining({ gatewayRefundId: 'gwr_legacy_twice', count: 2 }),
    ]);
    expect(await Refund.countDocuments({ gatewayRefundId: 'gwr_legacy_twice' })).toBe(2);
    await Refund.deleteMany({ gatewayRefundId: 'gwr_legacy_twice' });
    expect((await upgradeRefundIdIndex()).built).toBe(true);
  });

  it('gives an old refund (no gateway on it) the gateway of its payment before it checks', async () => {
    const { upgradeRefundIdIndex } = await import('../src/db/refundIdIndex.js');
    const c = await capturedPayment();
    const old = await Refund.collection.insertOne({
      merchantId: (await Payment.findById(c.p.id))?.merchantId,
      paymentId: (await Payment.findById(c.p.id))?._id,
      amount: 100,
      status: 'processed',
      gatewayRefundId: 'gwr_old_no_gateway',
    });
    await upgradeRefundIdIndex();
    expect((await Refund.findById(old.insertedId))?.gateway).toBe('swiftpay');
  });
});

describe('a review that cannot be booked has a truthful way to close (item 2)', () => {
  it('refund_unknown in another currency closes as recorded_elsewhere: nothing booked, the stop lifts, the full amount stays refundable', async () => {
    const c = await capturedPayment();
    await postWebhook(
      app,
      'swiftpay',
      refundEvent(c.p, { refundId: 'gwr_usd', reference: 'x', currency: 'USD' }),
    );
    const ex = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_unknown' });
    const res = await resolve(c.auth, ex?.id, {
      note: 'done in USD',
      outcome: 'recorded_elsewhere',
    });
    expect(res.status).toBe(200);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect((await getBalances(c.m.merchantId)).balanced).toBe(true);
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBeLessThan(300);
  });

  it('refund_unknown above what is left closes as recorded_elsewhere, and the same event again does not reopen it', async () => {
    const c = await capturedPayment();
    await Payment.updateOne({ _id: c.p.id }, { $set: { refundedAmount: 40000 } });
    const ev = refundEvent(c.p, { refundId: 'gwr_big', reference: 'x', amount: 30000 });
    await postWebhook(app, 'swiftpay', ev);
    const ex = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_unknown' });
    expect(
      (await resolve(c.auth, ex?.id, { note: 'booked elsewhere', outcome: 'recorded_elsewhere' }))
        .status,
    ).toBe(200);
    await postWebhook(app, 'swiftpay', { ...ev, id: `evt_${randomUUID()}` });
    expect(await ReconException.countDocuments({ paymentId: c.p.id, status: 'open' })).toBe(0);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
  });

  it('refund_repeated closes as recorded_elsewhere too', async () => {
    const c = await capturedPayment();
    const first = await askRefund(c.auth, c.p.id, 20000);
    const id = String(first.body.data.id);
    const gw = (/** @type {string} */ refundId, /** @type {string} */ currency) =>
      refundEvent(c.p, { refundId, reference: id, currency });
    await postWebhook(app, 'swiftpay', gw(`gwr_${id}`, 'INR'));
    await postWebhook(app, 'swiftpay', gw('gwr_other', 'USD'));
    const ex = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_repeated' });
    expect(
      (await resolve(c.auth, ex?.id, { note: 'recorded elsewhere', outcome: 'recorded_elsewhere' }))
        .status,
    ).toBe(200);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(1);
  });

  it('refund_mismatch in another currency closes as recorded_elsewhere: our reservation is given back, nothing booked', async () => {
    const c = await capturedPayment();
    gateway.setRefundMode('timeout_before_processing');
    await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const own = await Refund.findOne({ paymentId: c.p.id });
    gateway.refunds.set(String(own?._id), {
      refundId: 'gwr_held_usd',
      amount: 20000,
      currency: 'USD',
    });
    await sweep();
    const ex = await ReconException.findOne({
      reference: String(own?._id),
      reason: 'refund_mismatch',
    });
    expect(ex?.status).toBe('open');
    const bad = await resolve(c.auth, ex?.id, { note: 'x', outcome: 'book_gateway_amount' });
    expect(bad.status).toBe(409);
    const res = await resolve(c.auth, ex?.id, { note: 'USD', outcome: 'recorded_elsewhere' });
    expect(res.status).toBe(200);
    expect((await Refund.findById(own?._id))?.status).toBe('failed');
    expect(await Payment.findById(c.p.id)).toMatchObject({ refundPending: 0, refundedAmount: 0 });
    expect((await getBalances(c.m.merchantId)).balanced).toBe(true);
  });

  it('a held capture the gateway took at another amount also has a truthful outcome', async () => {
    const { OUTCOMES } = await import('../src/services/exceptionResolutionService.js');
    expect(OUTCOMES.capture_mismatch).toContain('recorded_elsewhere');
    expect(OUTCOMES.refund_mismatch).toContain('recorded_elsewhere');
    expect(OUTCOMES.refund_unknown).toContain('recorded_elsewhere');
    expect(OUTCOMES.refund_repeated).toContain('recorded_elsewhere');
  });
});

describe('a repeated gateway id is keyed by payment (P1)', () => {
  it('the same gateway refund id on two payments of one merchant blocks both', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const paid = async () => {
      const p = await pendingPayment(app, m.token, 50000);
      await postWebhook(app, 'swiftpay', capturedEvent(p));
      return p;
    };
    const a = await paid();
    const b = await paid();
    for (const p of [a, b])
      await postWebhook(
        app,
        'swiftpay',
        refundEvent(p, { refundId: 'gwr_shared', reference: 'x' }),
      );
    for (const p of [a, b]) {
      expect(await ReconException.countDocuments({ paymentId: p.id, status: 'open' })).toBe(1);
      expect((await askRefund(auth, p.id, 1000)).status).toBe(409);
    }
  });
});
