// Pins the words, keys and branches of the one-booking-per-gateway-id rules (mutation floor, audit round 6 batch A).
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
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { releaseReservation } from '../src/services/refundService.js';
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

/** @param {{ noCurrency?: boolean }} [opts] */
async function captured({ noCurrency } = {}) {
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
  event('refund.processed', { gatewayPaymentId: p.gatewayPaymentId, ...data });

/** @param {{ gatewayPaymentId: string }} p @param {Record<string, unknown>} data */
const deliver = async (p, data) => {
  const ev = refundEvent(p, data);
  await postWebhook(app, 'swiftpay', ev);
  return WebhookEvent.findOne({ eventId: ev.id });
};

/** @param {string} paymentId @param {'refund_after_release' | 'refund_repeated' | 'refund_unknown'} reason */
const reviewOf = (paymentId, reason) => ReconException.findOne({ paymentId, reason });

/** A refund of ours the gateway rejected, which it later confirms (so a refund_after_release review is open). */
async function releasedAndConfirmed(/** @type {Record<string, unknown>} */ over = {}) {
  const c = await captured();
  gateway.setRefundMode('reject');
  await askRefund(c.auth, c.p.id, 20000);
  gateway.setRefundMode('ok');
  const own = await Refund.findOne({ paymentId: c.p.id });
  const data = {
    refundId: 'gwr_late',
    reference: String(own?._id),
    amount: 20000,
    currency: 'INR',
    ...over,
  };
  await deliver(c.p, data);
  return { ...c, own, ex: await reviewOf(c.p.id, 'refund_after_release') };
}

describe('the note for a refund confirmed after release says what the gateway made', () => {
  it('names both amounts and currencies, and says it can be booked', async () => {
    const c = await releasedAndConfirmed();
    expect(c.ex?.note).toBe(
      'the gateway confirmed a refund we had released or seen rejected: we asked for ₹200.00, the gateway made ₹200.00; it can be booked',
    );
  });

  it('says it cannot be booked in another currency, and with no amount or no currency', async () => {
    const usd = await releasedAndConfirmed({ currency: 'USD' });
    expect(usd.ex?.note).toBe(
      "the gateway confirmed a refund we had released or seen rejected: we asked for ₹200.00, the gateway made 200.00 USD; the figures differ from the payment's, so it cannot be booked as a refund",
    );
    const noCurrency = await releasedAndConfirmed({ currency: undefined });
    expect(noCurrency.ex?.note).toContain('the gateway made 200.00 (no currency);');
    const none = await releasedAndConfirmed({ amount: undefined, currency: undefined });
    expect(none.ex?.note).toContain('the gateway made an unknown amount;');
    expect(none.ex?.note).toContain('cannot be booked as a refund');
    const noAmount = await releasedAndConfirmed({ amount: undefined });
    expect(noAmount.ex?.note).toContain('the gateway made an unknown amount;');
    expect(noAmount.ex?.note).toContain('cannot be booked as a refund');
  });
});

describe('a second gateway id for a refund that waits for its first', () => {
  it('opens refund_repeated keyed by refund and id, and the first review stays', async () => {
    const c = await releasedAndConfirmed();
    await deliver(c.p, {
      refundId: 'gwr_second',
      reference: String(c.own?._id),
      amount: 5000,
      currency: 'INR',
    });
    const repeated = await reviewOf(c.p.id, 'refund_repeated');
    expect(repeated?.reference).toBe(`${String(c.own?._id)}:gwr_second`);
    expect(repeated?.status).toBe('open');
    expect((await reviewOf(c.p.id, 'refund_after_release'))?.reference).toBe(String(c.own?._id));
  });

  it('the same id again is the same review, not a repeat', async () => {
    const c = await releasedAndConfirmed();
    await deliver(c.p, { refundId: 'gwr_late', reference: String(c.own?._id), amount: 20000 });
    expect(await ReconException.countDocuments({ paymentId: c.p.id })).toBe(1);
  });
});

describe('the review of an unexplained refund is keyed by gateway id and payment', () => {
  it('carries reference, id and payment; without an id it is the reference and the payment', async () => {
    const c = await captured();
    await deliver(c.p, { refundId: 'gwr_k1', reference: 'rf_k1', amount: 1000, currency: 'INR' });
    expect((await reviewOf(c.p.id, 'refund_unknown'))?.reference).toBe(`rf_k1:gwr_k1:${c.p.id}`);
    const d = await captured();
    await deliver(d.p, { reference: 'rf_k2', amount: 1000, currency: 'INR' });
    const noId = await reviewOf(d.p.id, 'refund_unknown');
    expect(noId?.reference).toBe(`rf_k2:${d.p.id}`);
    expect(noId?.gatewayRef).toBeUndefined();
  });

  it('a refund event with no id is flagged, never taken for one already booked', async () => {
    const c = await captured();
    const row = await deliver(c.p, { reference: 'rf_noid', amount: 1000, currency: 'INR' });
    expect(row?.note).toBe('anomaly:refund_unknown');
  });
});

describe('a gateway id already booked on another payment does not hide a report on this one', () => {
  it('the report on the second payment is a review, not "already applied"', async () => {
    const c = await captured();
    const other = await pendingPayment(app, c.m.token, 50000);
    await postWebhook(app, 'swiftpay', capturedEvent(other));
    const data = { refundId: 'gwr_two', reference: 'rf_two', amount: 3000, currency: 'INR' };
    await deliver(c.p, data);
    const ex = await reviewOf(c.p.id, 'refund_unknown');
    expect((await resolve(c.auth, ex?.id, 'book_external_refund')).status).toBe(200);
    const row = await deliver(other, data);
    expect(row?.note).toBe('anomaly:refund_unknown');
    expect((await reviewOf(other.id, 'refund_unknown'))?.status).toBe('open');
  });

  it('a refund of ours that still waits is not "booked" either: the report opens a review', async () => {
    const c = await captured();
    await askRefund(c.auth, c.p.id, 20000);
    const own = await Refund.findOne({ paymentId: c.p.id });
    expect(own).toMatchObject({ gatewayRefundId: `gwr_${String(own?._id)}`, gateway: 'swiftpay' });
    const row = await deliver(c.p, {
      refundId: own?.gatewayRefundId,
      reference: 'rf_unknown_ref',
      amount: 20000,
      currency: 'INR',
    });
    expect(row?.note).toBe('anomaly:refund_unknown');
  });
});

describe('a person closed it as handled elsewhere: the same report is not news', () => {
  it('answers already_applied and opens nothing', async () => {
    const c = await captured();
    const data = { refundId: 'gwr_el', reference: 'rf_el', amount: 3000, currency: 'USD' };
    await deliver(c.p, data);
    const ex = await reviewOf(c.p.id, 'refund_unknown');
    expect((await resolve(c.auth, ex?.id, 'recorded_elsewhere')).status).toBe(200);
    const again = await deliver(c.p, data);
    expect(again?.status).toBe('ignored');
    expect(again?.note).toBe('already_applied');
    expect(await ReconException.countDocuments({ paymentId: c.p.id, status: 'open' })).toBe(0);
  });

  it('on a payment with no currency recorded, rupees are assumed', async () => {
    const c = await captured({ noCurrency: true });
    await deliver(c.p, { refundId: 'gwr_nc', reference: 'rf_nc', amount: 4000, currency: 'INR' });
    const ex = await reviewOf(c.p.id, 'refund_unknown');
    expect(ex?.status).toBe('open');
    expect((await resolve(c.auth, ex?.id, 'book_external_refund')).status).toBe(200);
    const again = await deliver(c.p, {
      refundId: 'gwr_nc',
      reference: 'rf_nc',
      amount: 4000,
      currency: 'INR',
    });
    expect(again?.note).toBe('already_applied');
    const usd = await deliver(c.p, {
      refundId: 'gwr_nc',
      reference: 'rf_nc',
      amount: 4000,
      currency: 'USD',
    });
    expect(usd?.note).toBe('anomaly:refund_unknown');
  });
});

describe('booking a review whose id belongs to a refund of ours that waits', () => {
  /** @param {string} status */
  async function waitingWithId(status) {
    const c = await captured();
    await askRefund(c.auth, c.p.id, 20000);
    const own = await Refund.findOne({ paymentId: c.p.id });
    const id = String(own?.gatewayRefundId);
    await deliver(c.p, { refundId: id, reference: 'rf_x', amount: 20000, currency: 'INR' });
    const ex = await reviewOf(c.p.id, 'refund_unknown');
    await Refund.updateOne({ _id: own?._id }, { $set: { status } });
    return { ...c, own, id, ex };
  }

  it.each(['pending', 'unknown'])(
    'settles that refund (%s) instead of creating an external one',
    async (status) => {
      const c = await waitingWithId(status);
      expect((await resolve(c.auth, c.ex?.id, 'book_external_refund')).status).toBe(200);
      const all = await Refund.find({ paymentId: c.p.id });
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ status: 'processed', gatewayRefundId: c.id });
      expect(await Payment.findById(c.p.id)).toMatchObject({
        refundedAmount: 20000,
        refundPending: 0,
      });
    },
  );

  it('a refund that is already processed is not settled again: the id is booked', async () => {
    const c = await waitingWithId('processed');
    const res = await resolve(c.auth, c.ex?.id, 'book_external_refund');
    expect(res.body.error.code).toBe('REFUND_ALREADY_BOOKED');
  });
});

/** A request of ours held for review (the gateway refunded 7000), whose gateway id a person then booked as an outside refund. */
async function heldThenBookedElsewhere() {
  const c = await captured();
  const gid = `gwr_held_${randomUUID()}`;
  gateway.setRefundMode('timeout_before_processing');
  await askRefund(c.auth, c.p.id, 20000);
  gateway.setRefundMode('ok');
  const own = await Refund.findOne({ paymentId: c.p.id });
  gateway.refunds.set(String(own?._id), { refundId: gid, amount: 7000 });
  await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
  const hold = await ReconException.findOne({ reference: String(own?._id) });
  const data = { refundId: gid, reference: 'rf_zz', amount: 7000, currency: 'INR' };
  await deliver(c.p, data);
  const ex = await reviewOf(c.p.id, 'refund_unknown');
  await resolve(c.auth, ex?.id, 'book_external_refund');
  const row = await deliver(c.p, { ...data, reference: String(own?._id) });
  return { ...c, own, hold, row, gid };
}

describe('our request answered with an id that is booked elsewhere', () => {
  it('the answer is "already applied" and the request ends with a pointer to the booking', async () => {
    const c = await heldThenBookedElsewhere();
    expect(c.row?.status).toBe('ignored');
    expect(c.row?.note).toBe('already_applied');
    const ended = await Refund.findById(c.own?._id);
    const owner = await Refund.findOne({ gatewayRefundId: c.gid });
    expect(ended?.status).toBe('failed');
    expect(String(ended?.duplicateOf)).toBe(String(owner?._id));
    expect(ended?.heldAt).toBeUndefined();
    expect(await Payment.findById(c.p.id)).toMatchObject({
      refundPending: 0,
      refundedAmount: 7000,
    });
  });

  it('its hold closes with the reason', async () => {
    const c = await heldThenBookedElsewhere();
    const owner = await Refund.findOne({ gatewayRefundId: c.gid });
    expect(c.hold?.status).toBe('open');
    expect(await ReconException.findById(c.hold?._id)).toMatchObject({
      status: 'resolved',
      outcome: 'gateway_id_booked_elsewhere',
      note: `auto: the gateway refund of this request is already booked as refund ${String(owner?._id)}`,
    });
  });
});

describe('the resolver settling our request answers the reviews about its id', () => {
  it('they close as matching_event, with the reason', async () => {
    const c = await captured();
    gateway.setRefundMode('timeout_after_processing');
    await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const own = await Refund.findOne({ paymentId: c.p.id });
    await deliver(c.p, {
      refundId: `gwr_${String(own?._id)}`,
      reference: 'rf_other',
      amount: 20000,
      currency: 'INR',
    });
    const ex = await reviewOf(c.p.id, 'refund_unknown');
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    expect(await ReconException.findById(ex?.id)).toMatchObject({
      status: 'resolved',
      outcome: 'matching_event',
      note: 'auto: this gateway refund was booked as the refund it belongs to',
    });
  });
});

describe('what the gateway answered to our request is remembered, and what it did not is not', () => {
  it('a gateway that names no refund id leaves none on the request', async () => {
    const c = await captured();
    const real = gateway.createRefund;
    gateway.createRefund = async () => /** @type {any} */ ({});
    await askRefund(c.auth, c.p.id, 20000);
    gateway.createRefund = real;
    const own = await Refund.findOne({ paymentId: c.p.id });
    expect(own?.gatewayRefundId).toBeUndefined();
    expect(own?.gateway).toBeUndefined();
  });

  it('a request ended twice is ended once: the second release says there was nothing to undo', async () => {
    const c = await captured();
    gateway.setRefundMode('timeout_before_processing');
    await askRefund(c.auth, c.p.id, 20000);
    gateway.setRefundMode('ok');
    const own = await Refund.findOne({ paymentId: c.p.id });
    const run = async () => {
      const session = await mongoose.startSession();
      try {
        let result = null;
        await session.withTransaction(async () => {
          result = await releaseReservation(String(c.m.merchantId), String(own?._id), session);
        });
        return result;
      } finally {
        await session.endSession();
      }
    };
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
  });
});

describe('the words a person reads when a refund is refused', () => {
  it('a dispute on the payment, and the amount left when more is asked', async () => {
    const c = await captured();
    await Payment.updateOne(
      { _id: c.p.id },
      { $set: { disputedAmount: 10000, refundedAmount: 5000, refundPending: 2000 } },
    );
    const tooMuch = await askRefund(c.auth, c.p.id, 40000);
    expect(tooMuch.body.error.message).toBe('Refund exceeds refundable amount (33000 paise left)');
    await ReconException.create({
      merchantId: c.m.merchantId,
      gateway: 'swiftpay',
      date: '2026-12-25',
      reason: 'dispute_anomaly',
      reference: c.p.id,
      paymentId: c.p.id,
      status: 'open',
    });
    const blocked = await askRefund(c.auth, c.p.id, 100);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe(
      'A dispute on this payment needs review before it can be refunded (see Reconciliation)',
    );
  });
});
