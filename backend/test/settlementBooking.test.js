// Pins what booking a refund the gateway made records, says and refuses, down to the words, the keys and the defaults (mutation floor for settlementService, audit round 5).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import * as ledgerRepo from '../src/repositories/ledgerRepo.js';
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

/** @param {Record<string, string>} auth @param {unknown} id @param {string} outcome */
const resolve = (auth, id, outcome) =>
  request(app)
    .post(`/api/v1/reconciliation/exceptions/${id}/resolve`)
    .set(auth)
    .send({ note: 'checked', outcome });

async function captured(/** @type {{ noCurrency?: boolean }} */ { noCurrency } = {}) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  if (noCurrency)
    await Payment.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(p.id) },
      { $unset: { currency: '' } },
    );
  return { m, auth, p };
}

/** @param {{ gatewayPaymentId: string }} p @param {Record<string, unknown>} data */
const refundEvent = (p, data) =>
  postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: `gwr_${randomUUID()}`,
      reference: `rf_${randomUUID()}`,
      amount: 20000,
      currency: 'INR',
      ...data,
    }),
  );

const openUnknown = (/** @type {string} */ paymentId) =>
  ReconException.findOne({ paymentId, reason: 'refund_unknown', status: 'open' });

describe('a payment that never recorded its currency is in rupees', () => {
  it('books a refund the gateway made in INR, as an external refund, at its own amount', async () => {
    const c = await captured({ noCurrency: true });
    await refundEvent(c.p, { refundId: 'gwr_nocur', amount: 1234 });
    const ex = await openUnknown(c.p.id);
    const res = await resolve(c.auth, ex?.id, 'book_external_refund');
    expect(res.status).toBe(200);
    expect(await Refund.findOne({ paymentId: c.p.id })).toMatchObject({
      status: 'processed',
      amount: 1234,
      gatewayRefundId: 'gwr_nocur',
    });
  });

  it('a hold and a repeat on it say the payment is in INR', async () => {
    const c = await captured({ noCurrency: true });
    gateway.setRefundMode('timeout_before_processing');
    const asked = await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const refundId = String(
      asked.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id,
    );
    await refundEvent(c.p, { refundId: 'gwr_first', reference: refundId, amount: 7000 });
    await refundEvent(c.p, { refundId: 'gwr_second', reference: refundId, amount: 9000 });
    const held = await ReconException.findOne({ reference: refundId, reason: 'refund_mismatch' });
    expect(held).toMatchObject({ expectedCurrency: 'INR', actualCurrency: 'INR' });
    const again = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_repeated' });
    expect(again).toMatchObject({
      reference: `${refundId}:gwr_second`,
      gatewayRef: 'gwr_second',
      expected: 20000,
      expectedCurrency: 'INR',
      actual: 9000,
      actualCurrency: 'INR',
      note: 'the gateway reports this refund again with another id or other figures: it may have refunded twice',
    });
    expect(String(again?.gateway)).toBe('swiftpay');
  });
});

describe('what a person is told when the books refuse a refund', () => {
  it('another currency: both currencies in the words, nothing booked', async () => {
    const c = await captured();
    await refundEvent(c.p, { currency: 'USD' });
    const res = await resolve(c.auth, (await openUnknown(c.p.id))?.id, 'book_external_refund');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'REFUND_CURRENCY_MISMATCH',
      message: 'The gateway refunded in USD, the payment is in INR: it cannot be booked here',
    });
  });

  it('no currency at all is "an unknown currency"', async () => {
    const c = await captured();
    await refundEvent(c.p, { currency: undefined });
    const res = await resolve(c.auth, (await openUnknown(c.p.id))?.id, 'book_external_refund');
    expect(res.body.error.message).toBe(
      'The gateway refunded in an unknown currency, the payment is in INR: it cannot be booked here',
    );
  });

  it('an amount that is not a whole positive number of paise is refused, one paise is not', async () => {
    for (const amount of [0, -5, 1.5]) {
      const c = await captured();
      await refundEvent(c.p, { amount });
      const res = await resolve(c.auth, (await openUnknown(c.p.id))?.id, 'book_external_refund');
      expect(res.status, `amount ${amount}`).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'REFUND_AMOUNT_UNKNOWN',
        message: 'The gateway named no usable amount for this refund',
      });
    }
    const c = await captured();
    await refundEvent(c.p, { amount: 1 });
    const res = await resolve(c.auth, (await openUnknown(c.p.id))?.id, 'book_external_refund');
    expect(res.status).toBe(200);
    expect((await Payment.findById(c.p.id))?.refundedAmount).toBe(1);
  });

  it('an id booked already, and a payment that cannot take it, are said in words', async () => {
    const c = await captured();
    await refundEvent(c.p, { refundId: 'gwr_twice', reference: 'a', amount: 5000 });
    await refundEvent(c.p, { refundId: 'gwr_twice', reference: 'b', amount: 5000 });
    const [one, two] = await ReconException.find({ paymentId: c.p.id, status: 'open' }).sort({
      _id: 1,
    });
    expect((await resolve(c.auth, one?.id, 'book_external_refund')).status).toBe(200);
    const dup = await resolve(c.auth, two?.id, 'book_external_refund');
    expect(dup.body.error).toMatchObject({
      code: 'REFUND_ALREADY_BOOKED',
      message: 'The gateway refund gwr_twice is already booked',
    });
    const d = await captured();
    await refundEvent(d.p, { amount: 30000 });
    await Payment.updateOne({ _id: d.p.id }, { $set: { refundedAmount: 30000 } });
    const none = await resolve(d.auth, (await openUnknown(d.p.id))?.id, 'book_external_refund');
    expect(none.body.error.message).toBe(
      'The payment can no longer take this refund (it was refunded again, or is disputed): nothing was booked',
    );
  });
});

describe('what an external refund and its reservation look like in the books', () => {
  it('the refund says where it came from, and its reservation is journaled under its own key', async () => {
    const c = await captured();
    await refundEvent(c.p, { refundId: 'gwr_keys', amount: 8000 });
    await resolve(c.auth, (await openUnknown(c.p.id))?.id, 'book_external_refund');
    const refund = await Refund.findOne({ paymentId: c.p.id });
    expect(refund?.reason).toBe('made at the gateway outside this system; recorded by a person');
    expect(
      await ledgerRepo.findByKey(c.m.merchantId, `refund-reserve:${refund?._id}`),
    ).toBeTruthy();
    expect(await ledgerRepo.findByKey(c.m.merchantId, `refund-settle:${refund?._id}`)).toBeTruthy();
  });

  it('a released refund that is booked again is journaled under a new key, and the first one stays', async () => {
    const c = await captured();
    gateway.setRefundMode('reject');
    const asked = await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const id = String(asked.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id);
    await refundEvent(c.p, { refundId: 'gwr_again', reference: id, amount: 20000 });
    const ex = await ReconException.findOne({ reference: id, reason: 'refund_after_release' });
    expect((await resolve(c.auth, ex?.id, 'book_refund')).status).toBe(200);
    for (const key of [`refund-reserve:${id}`, `refund-rereserve:${id}`, `refund-settle:${id}`])
      expect(await ledgerRepo.findByKey(c.m.merchantId, key), key).toBeTruthy();
  });

  it('an automatic refund of a late capture, released and then confirmed, is booked against the receivable and leaves the payment as it was', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const p = await pendingPayment(app, m.token, 50000);
    await postWebhook(
      app,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId, reference: p.id }),
    );
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    const orphan = await Refund.findOne({ paymentId: p.id, orphan: true });
    expect(orphan?.status).toBe('pending');
    gateway.setRefundMode('reject');
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    gateway.setRefundMode('ok');
    expect((await Refund.findById(orphan?._id))?.status).toBe('failed');
    await refundEvent(p, { refundId: 'gwr_orphan', reference: String(orphan?._id), amount: 50000 });
    const ex = await ReconException.findOne({
      reference: String(orphan?._id),
      reason: 'refund_after_release',
    });
    expect(ex?.status).toBe('open');
    const res = await resolve(auth, ex?.id, 'book_refund');
    expect(res.status).toBe(200);
    expect(await Refund.findById(orphan?._id)).toMatchObject({
      status: 'processed',
      amount: 50000,
    });
    expect(await Payment.findById(p.id)).toMatchObject({
      status: 'failed',
      refundedAmount: 0,
      refundPending: 0,
    });
    const books = await getBalances(m.merchantId);
    expect(books.balanced).toBe(true);
    expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
  });
});

describe('a second gateway id under a refund that is still held', () => {
  async function heldRefund() {
    const c = await captured();
    gateway.setRefundMode('timeout_before_processing');
    const asked = await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const id = String(asked.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id);
    return { ...c, id };
  }

  it('the same id again is the same review, not a second one', async () => {
    const c = await heldRefund();
    for (let i = 0; i < 3; i += 1)
      await refundEvent(c.p, { refundId: 'gwr_same', reference: c.id, amount: 7000 });
    expect(
      await ReconException.countDocuments({ merchantId: c.m.merchantId, status: 'open' }),
    ).toBe(1);
  });

  it('a currency the gateway sent as something other than text is not recorded', async () => {
    const c = await heldRefund();
    await refundEvent(c.p, { refundId: 'gwr_num', reference: c.id, amount: 7000, currency: 5 });
    const ex = await ReconException.findOne({ reference: c.id, reason: 'refund_mismatch' });
    expect(ex?.actualCurrency).toBeUndefined();
  });

  it('when the refund settles, the other id becomes a review with its own figures', async () => {
    const c = await heldRefund();
    await refundEvent(c.p, { refundId: 'gwr_odd', reference: c.id, amount: 7000, currency: 'USD' });
    await refundEvent(c.p, { refundId: 'gwr_right', reference: c.id, amount: 20000 });
    const odd = await ReconException.findOne({ paymentId: c.p.id, reason: 'refund_repeated' });
    expect(odd).toMatchObject({
      reference: `${c.id}:gwr_odd`,
      gatewayRef: 'gwr_odd',
      expected: 20000,
      expectedCurrency: 'INR',
      actual: 7000,
      actualCurrency: 'USD',
      status: 'open',
      note: 'the gateway reports this refund again with another id or other figures: it may have refunded twice',
    });
    const closed = await ReconException.findOne({ reference: c.id, reason: 'refund_mismatch' });
    expect(closed).toMatchObject({
      status: 'resolved',
      outcome: 'matching_event',
      note: 'auto: the gateway later reported this refund correctly',
    });
  });
});
