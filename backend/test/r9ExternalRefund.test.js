// A refund the gateway made that we cannot match is booked or declined by a person with an explicit outcome, at the gateway's own amount.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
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

async function capturedPayment(amount = 50000) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, auth, p };
}

/** A refund event the gateway sends for a refund we never made. */
const unknownRefund = (
  /** @type {{ gatewayPaymentId: string }} */ p,
  /** @type {Record<string, unknown>} */ over = {},
) =>
  event('refund.processed', {
    gatewayPaymentId: p.gatewayPaymentId,
    refundId: `gwr_${randomUUID()}`,
    reference: `rf_${randomUUID()}`,
    amount: 20000,
    currency: 'INR',
    ...over,
  });

const openOn = (
  /** @type {string} */ paymentId,
  /** @type {'refund_unknown' | 'refund_repeated'} */ reason,
) => ReconException.findOne({ paymentId, reason, status: 'open' });

describe('a refund made outside the app (refund_unknown)', () => {
  it('takes only explicit outcomes, not a bare note', async () => {
    const c = await capturedPayment();
    await postWebhook(app, 'swiftpay', unknownRefund(c.p));
    const ex = await openOn(c.p.id, 'refund_unknown');
    const res = await resolve(c.auth, ex?.id, { note: 'seen at the gateway' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('OUTCOME_REQUIRED');
    expect((await ReconException.findById(ex?.id))?.status).toBe('open');
  });

  it('"book_external_refund" records the refund with the gateway id and amount; what is left is refundable, and no more', async () => {
    const c = await capturedPayment();
    const ev = unknownRefund(c.p, { refundId: 'gwr_outside_1', amount: 12000 });
    await postWebhook(app, 'swiftpay', ev);
    const ex = await openOn(c.p.id, 'refund_unknown');
    expect(ex?.actual).toBe(12000);
    expect(ex?.gatewayRef).toBe('gwr_outside_1');
    const res = await resolve(c.auth, ex?.id, {
      note: 'refunded from the dashboard',
      outcome: 'book_external_refund',
    });
    expect(res.status).toBe(200);
    const refunds = await Refund.find({ paymentId: c.p.id });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      amount: 12000,
      status: 'processed',
      gatewayRefundId: 'gwr_outside_1',
    });
    expect(await Payment.findById(c.p.id)).toMatchObject({
      status: 'partially_refunded',
      refundedAmount: 12000,
      refundPending: 0,
    });
    const books = await getBalances(c.m.merchantId);
    expect(books.balanced).toBe(true);
    expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
    expect((await askRefund(c.auth, c.p.id, 38001)).status).toBe(400); // only 38000 is left
    expect((await askRefund(c.auth, c.p.id, 38000)).status).toBeLessThan(300);
  });

  it('the same gateway event delivered again after booking opens nothing', async () => {
    const c = await capturedPayment();
    const ev = unknownRefund(c.p, { refundId: 'gwr_outside_2' });
    await postWebhook(app, 'swiftpay', ev);
    const ex = await openOn(c.p.id, 'refund_unknown');
    await resolve(c.auth, ex?.id, { note: 'ok', outcome: 'book_external_refund' });
    const again = { ...ev, id: `evt_${randomUUID()}` };
    await postWebhook(app, 'swiftpay', again);
    expect((await WebhookEvent.findOne({ eventId: again.id }))?.note).toBe('already_applied');
    expect(await ReconException.countDocuments({ paymentId: c.p.id, status: 'open' })).toBe(0);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(1);
  });

  it('one gateway refund id is booked once, even when it was reported under two references', async () => {
    const c = await capturedPayment();
    await postWebhook(app, 'swiftpay', unknownRefund(c.p, { refundId: 'gwr_dup', reference: 'a' }));
    await postWebhook(app, 'swiftpay', unknownRefund(c.p, { refundId: 'gwr_dup', reference: 'b' }));
    const open = await ReconException.find({ paymentId: c.p.id, status: 'open' });
    expect(open).toHaveLength(2);
    const first = await resolve(c.auth, open[0]?.id, {
      note: 'x',
      outcome: 'book_external_refund',
    });
    expect(first.status).toBe(200);
    const second = await resolve(c.auth, open[1]?.id, {
      note: 'x',
      outcome: 'book_external_refund',
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('REFUND_ALREADY_BOOKED');
    expect((await ReconException.findById(open[1]?.id))?.status).toBe('open');
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(1);
  });

  it('without capacity the answer is 409 and the review stays open, nothing booked', async () => {
    const c = await capturedPayment();
    await postWebhook(app, 'swiftpay', unknownRefund(c.p, { amount: 30000 }));
    const ex = await openOn(c.p.id, 'refund_unknown');
    await Payment.updateOne({ _id: c.p.id }, { $set: { refundedAmount: 30000 } }); // refunded another way meanwhile
    const res = await resolve(c.auth, ex?.id, { note: 'x', outcome: 'book_external_refund' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_NO_CAPACITY');
    expect((await ReconException.findById(ex?.id))?.status).toBe('open');
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundedAmount: 30000,
      refundPending: 0,
    });
  });

  it('a gateway currency that differs from the payment is refused, and so is a missing amount', async () => {
    const c = await capturedPayment();
    await postWebhook(app, 'swiftpay', unknownRefund(c.p, { currency: 'USD' }));
    const ex = await openOn(c.p.id, 'refund_unknown');
    const res = await resolve(c.auth, ex?.id, { note: 'x', outcome: 'book_external_refund' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_CURRENCY_MISMATCH');
    expect((await ReconException.findById(ex?.id))?.status).toBe('open');
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    const no = await resolve(c.auth, ex?.id, {
      note: 'it was in dollars',
      outcome: 'not_refunded',
    });
    expect(no.status).toBe(200);
  });

  it('"not_refunded" books nothing and lifts the stop: the full amount can be refunded', async () => {
    const c = await capturedPayment();
    await postWebhook(app, 'swiftpay', unknownRefund(c.p));
    const ex = await openOn(c.p.id, 'refund_unknown');
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBe(409);
    const res = await resolve(c.auth, ex?.id, { note: 'a test refund', outcome: 'not_refunded' });
    expect(res.status).toBe(200);
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect((await askRefund(c.auth, c.p.id, 50000)).status).toBeLessThan(300);
  });

  it('refund_repeated takes the same outcomes: the second refund id is booked at its own amount', async () => {
    const c = await capturedPayment();
    const first = await askRefund(c.auth, c.p.id, 20000);
    const refundId = String(first.body.data.id);
    const gw = (/** @type {string} */ id, /** @type {number} */ amount) =>
      event('refund.processed', {
        gatewayPaymentId: c.p.gatewayPaymentId,
        refundId: id,
        reference: refundId,
        amount,
        currency: 'INR',
      });
    await postWebhook(app, 'swiftpay', gw(`gwr_${refundId}`, 20000));
    await postWebhook(app, 'swiftpay', gw('gwr_second', 7000));
    const ex = await openOn(c.p.id, 'refund_repeated');
    expect(ex?.actual).toBe(7000);
    expect((await resolve(c.auth, ex?.id, { note: 'only a note' })).status).toBe(400);
    const res = await resolve(c.auth, ex?.id, {
      note: 'both are real',
      outcome: 'book_external_refund',
    });
    expect(res.status).toBe(200);
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundedAmount: 27000,
      refundPending: 0,
    });
    expect(await Refund.countDocuments({ paymentId: c.p.id, status: 'processed' })).toBe(2);
  });

  it('a second, different gateway refund on the same refund gets its own review', async () => {
    const c = await capturedPayment();
    const first = await askRefund(c.auth, c.p.id, 20000);
    const refundId = String(first.body.data.id);
    const gw = (/** @type {string} */ id) =>
      event('refund.processed', {
        gatewayPaymentId: c.p.gatewayPaymentId,
        refundId: id,
        reference: refundId,
        amount: 20000,
        currency: 'INR',
      });
    await postWebhook(app, 'swiftpay', gw(`gwr_${refundId}`));
    await postWebhook(app, 'swiftpay', gw('gwr_other_a'));
    await postWebhook(app, 'swiftpay', gw('gwr_other_b'));
    const open = await ReconException.find({ paymentId: c.p.id, status: 'open' });
    expect(open.map((e) => e.gatewayRef).sort()).toEqual(['gwr_other_a', 'gwr_other_b']);
  });
});

/** A refund of 20000 that was released, then confirmed by the gateway with other figures. */
async function releasedThenConfirmed(/** @type {Record<string, unknown>} */ figures) {
  const c = await capturedPayment();
  gateway.setRefundMode('reject');
  const res = await askRefund(c.auth, c.p.id, 20000);
  gateway.setRefundMode('ok');
  const refundId = String(res.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id);
  expect((await Refund.findById(refundId))?.status).toBe('failed');
  await postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      gatewayPaymentId: c.p.gatewayPaymentId,
      refundId: `gwr_${refundId}`,
      reference: refundId,
      amount: 20000,
      currency: 'INR',
      ...figures,
    }),
  );
  const ex = await ReconException.findOne({ reference: refundId, reason: 'refund_after_release' });
  return { ...c, refundId, ex };
}

describe('a released refund the gateway confirms with another amount', () => {
  it('the note and the exception show both amounts and both currencies', async () => {
    const c = await releasedThenConfirmed({ amount: 500 });
    expect(c.ex).toMatchObject({ expected: 20000, actual: 500 });
    expect(c.ex?.note).toContain('₹200.00');
    expect(c.ex?.note).toContain('₹5.00');
    const list = await request(app)
      .get('/api/v1/reconciliation/exceptions?status=open')
      .set(c.auth);
    const row = list.body.data.find((/** @type {{ id: string }} */ e) => e.id === String(c.ex?.id));
    expect(row).toMatchObject({
      expected: 20000,
      actual: 500,
      expectedCurrency: 'INR',
      actualCurrency: 'INR',
    });
  });

  it('"book_refund" books what the gateway moved (500), and the rest of the reservation is free', async () => {
    const c = await releasedThenConfirmed({ amount: 500 });
    const res = await resolve(c.auth, c.ex?.id, { note: 'confirmed', outcome: 'book_refund' });
    expect(res.status).toBe(200);
    expect(await Refund.findById(c.refundId)).toMatchObject({ status: 'processed', amount: 500 });
    expect(await Payment.findById(c.p.id)).toMatchObject({
      status: 'partially_refunded',
      refundedAmount: 500,
      refundPending: 0,
    });
    const books = await getBalances(c.m.merchantId);
    expect(books.balanced).toBe(true);
    expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
    expect((await askRefund(c.auth, c.p.id, 49500)).status).toBeLessThan(300);
  });

  it('a currency that differs is refused: 409, review still open, nothing changed', async () => {
    const c = await releasedThenConfirmed({ amount: 500, currency: 'USD' });
    expect(c.ex?.note).toContain('USD');
    const res = await resolve(c.auth, c.ex?.id, { note: 'x', outcome: 'book_refund' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_CURRENCY_MISMATCH');
    expect((await ReconException.findById(c.ex?.id))?.status).toBe('open');
    expect((await Refund.findById(c.refundId))?.status).toBe('failed');
    expect(await Payment.findById(c.p.id)).toMatchObject({ refundedAmount: 0, refundPending: 0 });
  });

  it('a gateway amount larger than what is left is refused with 409', async () => {
    const c = await releasedThenConfirmed({ amount: 60000 });
    const res = await resolve(c.auth, c.ex?.id, { note: 'x', outcome: 'book_refund' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_NO_CAPACITY');
    expect((await ReconException.findById(c.ex?.id))?.status).toBe('open');
  });
});

describe('booking with another refund still waiting on the payment', () => {
  it('keeps the other refund reserved (the payment is re-read after the new reservation)', async () => {
    const c = await capturedPayment();
    gateway.setRefundMode('reject');
    const a = await askRefund(c.auth, c.p.id, 20000);
    const aId = String(a.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id);
    gateway.setRefundMode('timeout_before_processing');
    await askRefund(c.auth, c.p.id, 10000); // stays waiting: the gateway never answered
    gateway.setRefundMode('ok');
    expect((await Payment.findById(c.p.id))?.refundPending).toBe(10000);
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: c.p.gatewayPaymentId,
        refundId: 'gwr_late_a',
        reference: aId,
        amount: 20000,
        currency: 'INR',
      }),
    );
    const ex = await ReconException.findOne({ reference: aId, reason: 'refund_after_release' });
    const res = await resolve(c.auth, ex?.id, { note: 'confirmed', outcome: 'book_refund' });
    expect(res.status).toBe(200);
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundedAmount: 20000,
      refundPending: 10000,
    });
  });
});

describe('a held refund the gateway made at another amount (refund_mismatch)', () => {
  /** @param {Record<string, unknown>} gw what the gateway really refunded */
  async function heldWith(gw) {
    const c = await capturedPayment();
    gateway.setRefundMode('timeout_before_processing');
    const res = await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const refundId = String(
      res.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id,
    );
    gateway.refunds.set(refundId, { refundId: 'gwr_held', amount: 7000, ...gw });
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    const ex = await ReconException.findOne({ reference: refundId, reason: 'refund_mismatch' });
    return { ...c, refundId, ex };
  }

  it('the exception carries both amounts, both currencies and the gateway id', async () => {
    const c = await heldWith({});
    expect(c.ex).toMatchObject({
      expected: 20000,
      actual: 7000,
      expectedCurrency: 'INR',
      actualCurrency: 'INR',
      gatewayRef: 'gwr_held',
    });
  });

  it('"book_gateway_amount" books what the gateway refunded, and the rest of the reservation is free', async () => {
    const c = await heldWith({});
    const res = await resolve(c.auth, c.ex?.id, { note: 'seen', outcome: 'book_gateway_amount' });
    expect(res.status).toBe(200);
    expect(await Refund.findById(c.refundId)).toMatchObject({
      status: 'processed',
      amount: 7000,
      gatewayRefundId: 'gwr_held',
    });
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundedAmount: 7000,
      refundPending: 0,
    });
    const books = await getBalances(c.m.merchantId);
    expect(books.balanced).toBe(true);
    expect(books.accounts.find((a) => a.account === 'refunds_payable')?.balance).toBe(0);
    expect((await askRefund(c.auth, c.p.id, 43000)).status).toBeLessThan(300);
  });

  it('refuses another currency with 409 and leaves the hold as it was', async () => {
    const c = await heldWith({ currency: 'USD' });
    const res = await resolve(c.auth, c.ex?.id, { note: 'x', outcome: 'book_gateway_amount' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REFUND_CURRENCY_MISMATCH');
    expect((await ReconException.findById(c.ex?.id))?.status).toBe('open');
    expect(await Refund.findById(c.refundId)).toMatchObject({ amount: 20000 });
    expect((await Refund.findById(c.refundId))?.status).not.toBe('failed');
    expect(await Payment.findById(c.p.id)).toMatchObject({ refundPending: 20000 });
  });
});

describe('two gateway refund ids reported under one refund of ours that is still waiting', () => {
  /** A refund of 20000 the gateway never answered, and an event for it with another amount. */
  async function heldByEvent(
    /** @type {string} */ gwId,
    /** @type {Record<string, unknown>} */ over,
  ) {
    const c = await capturedPayment();
    gateway.setRefundMode('timeout_before_processing');
    const res = await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const refundId = String(
      res.body.data?.id ?? (await Refund.findOne({ paymentId: c.p.id }))?._id,
    );
    const send = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ extra) =>
      postWebhook(
        app,
        'swiftpay',
        event('refund.processed', {
          gatewayPaymentId: c.p.gatewayPaymentId,
          refundId: id,
          reference: refundId,
          amount: 20000,
          currency: 'INR',
          ...extra,
        }),
      );
    await send(gwId, over);
    return { ...c, refundId, send };
  }

  it('the second id does not hide behind the hold of the first: it gets its own review', async () => {
    const c = await heldByEvent('gwr_first', { amount: 7000 });
    await c.send('gwr_second', { amount: 9000 });
    const open = await ReconException.find({ paymentId: c.p.id, status: 'open' });
    // The held refund still blocks refunds on its payment (it names it), beside the review of the second id.
    expect(open.map((e) => [e.reason, e.gatewayRef, e.actual]).sort()).toEqual([
      ['refund_mismatch', 'gwr_first', 7000],
      ['refund_repeated', 'gwr_second', 9000],
    ]);
    expect(await ReconException.countDocuments({ reference: c.refundId, status: 'open' })).toBe(1);
  });

  it('when the refund then settles on a correct event, the hold on the other id turns into a review, not into silence', async () => {
    const c = await heldByEvent('gwr_first', { amount: 7000 });
    await c.send('gwr_real', {}); // the correct figures: the refund settles and the old hold ends
    expect((await Refund.findById(c.refundId))?.status).toBe('processed');
    const open = await ReconException.find({ merchantId: c.m.merchantId, status: 'open' });
    expect(open.map((e) => [e.reason, e.gatewayRef, e.actual])).toEqual([
      ['refund_repeated', 'gwr_first', 7000],
    ]);
    expect(
      await ReconException.countDocuments({
        reference: c.refundId,
        reason: 'refund_mismatch',
        status: 'open',
      }),
    ).toBe(0);
  });
});
