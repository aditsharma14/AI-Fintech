// Pins for the files split out of the reconciliation and webhook services: each assertion kills a mutant the 90 % floor found alive.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { Dispute } from '../src/models/dispute.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { ReconException } from '../src/models/reconException.js';
import * as ledger from '../src/services/ledgerService.js';
import { listExceptions } from '../src/services/reconciliation/list.js';
import {
  DAY_MS,
  SETTLEABLE,
  flag,
  chargebackOwner,
} from '../src/services/reconciliation/shared.js';
import { settle, settleRefund, settleDispute } from '../src/services/reconciliation/booking.js';
import {
  earlierAnswer,
  releasedRefundText,
  settledRefundProblem,
} from '../src/services/webhook/refunds.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

const oid = (/** @type {string} */ id) => new mongoose.Types.ObjectId(id);

async function captured(amount = 50000) {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, p, auth: { Authorization: `Bearer ${m.token}` } };
}

/** @param {{ m: { merchantId: string }, p: { id: string }, auth: Record<string, string> }} c @param {number} amount */
async function askRefund(c, amount) {
  const res = await request(app)
    .post(`/api/v1/payments/${c.p.id}/refunds`)
    .set(c.auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });
  return res.body.data.id;
}

describe('reconciliation shared parts', () => {
  it('a day is 86,400,000 ms and a payment settles from captured, partially refunded or refunded', () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(SETTLEABLE).toEqual(['captured', 'partially_refunded', 'refunded']);
  });

  it('flag records the exception for the run and counts it', async () => {
    const m = await registerMerchant(app);
    const run = { gateway: 'swiftpay', date: '2026-02-03', exceptions: {} };
    const reference = `ref-${randomUUID()}`;
    await flag(
      /** @type {never} */ (run),
      /** @type {never} */ ({
        reason: 'missing_in_settlement',
        reference,
        merchantId: m.merchantId,
      }),
    );
    expect(run.exceptions).toEqual({ missing_in_settlement: 1 });
    const row = await ReconException.findOne({ reference }).lean();
    expect(row?.reason).toBe('missing_in_settlement');
    expect([row?.gateway, row?.date]).toEqual(['swiftpay', '2026-02-03']);
  });

  it('a chargeback is owned by the merchant of its payment, and by nobody when the payment is unknown', async () => {
    const c = await captured();
    const run = { gateway: 'swiftpay' };
    const owner = await chargebackOwner(
      /** @type {never} */ (run),
      /** @type {never} */ ({ gatewayPaymentId: c.p.gatewayPaymentId }),
    );
    expect(String(owner)).toBe(c.m.merchantId);
    const none = await chargebackOwner(
      /** @type {never} */ (run),
      /** @type {never} */ ({ gatewayPaymentId: 'gw_nobody' }),
    );
    expect(none).toBeUndefined();
    const other = await chargebackOwner(
      /** @type {never} */ ({ gateway: 'flakypay' }),
      /** @type {never} */ ({ gatewayPaymentId: c.p.gatewayPaymentId }),
    );
    expect(other).toBeUndefined();
  });
});

describe('the exception list', () => {
  it('shows what is refundable beside refund reviews only, for the merchant own payments, newest first', async () => {
    const mine = await captured(40000);
    const theirs = await captured(30000);
    const extra = await pendingPayment(app, mine.m.token, 20000);
    await Payment.collection.updateOne({ _id: oid(mine.p.id) }, { $unset: { currency: '' } });
    const base = { gateway: 'swiftpay', date: '2026-02-03' };
    const merchantId = oid(mine.m.merchantId);
    const first = await ReconException.create({
      ...base,
      merchantId,
      reason: 'refund_unknown',
      reference: `a-${randomUUID()}`,
      paymentId: oid(mine.p.id),
    });
    const second = await ReconException.create({
      ...base,
      merchantId,
      reason: 'capture_mismatch',
      reference: `b-${randomUUID()}`,
      paymentId: oid(extra.id),
    });
    const third = await ReconException.create({
      ...base,
      merchantId,
      reason: 'refund_unknown',
      reference: `c-${randomUUID()}`,
      paymentId: oid(theirs.p.id),
    });
    const rows = await listExceptions(mine.m.merchantId, 'open');
    expect(rows.map((r) => String(r._id))).toEqual([third._id, second._id, first._id].map(String));
    const [foreign, notRefund, own] = rows;
    expect(own.refundable).toBe(40000);
    expect(own.refundableCurrency).toBe('INR');
    expect(notRefund.refundable).toBeNull();
    expect(notRefund.refundableCurrency).toBeNull();
    expect(foreign.refundable).toBeNull();
    expect(foreign.refundableCurrency).toBeNull();
  });
});

describe('booking a settlement line', () => {
  /** @param {() => Promise<unknown>} run */
  async function endsItsSessions(run) {
    const real = mongoose.startSession.bind(mongoose);
    /** @type {import('mongoose').ClientSession[]} */
    const seen = [];
    vi.spyOn(mongoose, 'startSession').mockImplementation(async (...args) => {
      const s = await real(...args);
      seen.push(s);
      return s;
    });
    await run();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.hasEnded)).toBe(true);
    vi.restoreAllMocks();
  }

  it('a payout is booked once and a replay of the same file books nothing', async () => {
    const c = await captured(50000);
    const payment = await Payment.findById(c.p.id).lean();
    if (!payment) throw new Error('no payment');
    await endsItsSessions(async () => {
      expect(await settle(payment, 49000, 49000, '2026-02-03')).toBe(true);
    });
    expect(await settle(payment, 49000, 49000, '2026-02-03')).toBe(false);
    expect(await JournalEntry.countDocuments({ idempotencyKey: `settle:${c.p.id}` })).toBe(1);
  });

  it('a payout after an earlier part is keyed by its date, even when it equals the whole', async () => {
    const c = await captured(50000);
    await Payment.collection.updateOne({ _id: oid(c.p.id) }, { $set: { settledNet: 100 } });
    const payment = await Payment.findById(c.p.id).lean();
    if (!payment) throw new Error('no payment');
    expect(await settle(payment, 49000, 49000, '2026-02-04')).toBe(true);
    expect(
      await JournalEntry.countDocuments({ idempotencyKey: `settle:${c.p.id}:2026-02-04` }),
    ).toBe(1);
    expect(await JournalEntry.countDocuments({ idempotencyKey: `settle:${c.p.id}` })).toBe(0);
  });

  it('a refund line is booked once, ends its session, and is claimed only if the posting stands', async () => {
    const c = await captured(50000);
    const id = await askRefund(c, 1000);
    const refund = await Refund.findById(id).lean();
    if (!refund) throw new Error('no refund');
    const post = vi.spyOn(ledger, 'post').mockRejectedValueOnce(new Error('ledger down'));
    await expect(settleRefund(refund)).rejects.toThrow('ledger down');
    post.mockRestore();
    expect((await Refund.findById(id).lean())?.settledAt).toBeUndefined();
    await endsItsSessions(async () => {
      expect(await settleRefund(refund)).toBe(true);
    });
    expect(await settleRefund(refund)).toBe(false);
    expect(await JournalEntry.countDocuments({ idempotencyKey: `settle-refund:${id}` })).toBe(1);
  });

  it('a lost dispute line is booked once, ends its session, and is claimed only if the posting stands', async () => {
    const c = await captured(50000);
    const dispute = await Dispute.create({
      merchantId: oid(c.m.merchantId),
      paymentId: oid(c.p.id),
      gateway: 'swiftpay',
      gatewayDisputeId: `dp_${randomUUID()}`,
      amount: 2000,
      status: 'lost',
    });
    const post = vi.spyOn(ledger, 'post').mockRejectedValueOnce(new Error('ledger down'));
    await expect(settleDispute(dispute)).rejects.toThrow('ledger down');
    post.mockRestore();
    expect((await Dispute.findById(dispute._id).lean())?.settledAt).toBeUndefined();
    await endsItsSessions(async () => {
      expect(await settleDispute(dispute)).toBe(true);
    });
    expect(await settleDispute(dispute)).toBe(false);
    expect(
      await JournalEntry.countDocuments({ idempotencyKey: `settle-dispute:${dispute._id}` }),
    ).toBe(1);
  });
});

describe('what the gateway repeats about a refund', () => {
  const done = { status: 'processed', amount: 1000, gatewayRefundId: 'rfnd_1' };

  it('the same id, amount and currency is a repeat, even for a payment with no currency', () => {
    const payment = /** @type {never} */ ({});
    const data = /** @type {never} */ ({ refundId: 'rfnd_1', amount: 1000, currency: 'INR' });
    expect(settledRefundProblem(done, payment, data)).toBeNull();
  });

  it('another id, another amount or another currency is a repeated refund', () => {
    const payment = /** @type {never} */ ({ currency: 'INR' });
    const same = { refundId: 'rfnd_1', amount: 1000, currency: 'INR' };
    expect(
      settledRefundProblem(done, payment, /** @type {never} */ ({ ...same, refundId: 'rfnd_2' })),
    ).toBe('refund_repeated');
    expect(
      settledRefundProblem(done, payment, /** @type {never} */ ({ ...same, amount: 900 })),
    ).toBe('refund_repeated');
    expect(
      settledRefundProblem(done, payment, /** @type {never} */ ({ ...same, currency: 'USD' })),
    ).toBe('refund_repeated');
  });

  it('describes a refund confirmed after release, with the words a person reads', () => {
    const payment = /** @type {never} */ ({ amount: 5000 });
    const refund = { amount: 1000 };
    const same = releasedRefundText(
      payment,
      refund,
      /** @type {never} */ ({ amount: 1000, currency: 'INR' }),
    );
    expect(same).toContain('we asked for ₹10.00, the gateway made ₹10.00');
    expect(same).toContain('; it can be booked');
    const odd = releasedRefundText(payment, refund, /** @type {never} */ ({ currency: 'INR' }));
    expect(odd).toContain('the gateway made an unknown amount');
    expect(odd).toContain('cannot be booked as a refund');
    const usd = releasedRefundText(
      payment,
      refund,
      /** @type {never} */ ({ amount: 1000, currency: 'USD' }),
    );
    expect(usd).toContain('cannot be booked as a refund');
  });
});

describe('an earlier answer about the same gateway refund', () => {
  /** @param {Partial<Record<string, unknown>>} over */
  async function answered(over) {
    const c = await captured();
    const ref = `gw_${randomUUID()}`;
    await ReconException.create({
      gateway: 'swiftpay',
      date: '2026-02-03',
      merchantId: oid(c.m.merchantId),
      paymentId: oid(c.p.id),
      reason: 'refund_unknown',
      reference: `r-${randomUUID()}`,
      gatewayRef: ref,
      actual: 2000,
      actualCurrency: 'INR',
      status: 'resolved',
      outcome: 'recorded_elsewhere',
      resolvedAt: new Date('2026-02-01T10:00:00Z'),
      resolvedBy: 'sam@example.com',
      ...over,
    });
    const payment = await Payment.findById(c.p.id);
    return { payment: /** @type {never} */ (payment), ref };
  }

  it('says nothing when the report has no gateway id or nobody answered', async () => {
    const { payment, ref } = await answered({});
    expect(
      await earlierAnswer(payment, /** @type {never} */ ({}), /** @type {never} */ (null)),
    ).toEqual({
      quiet: false,
      reminder: '',
    });
    expect(
      await earlierAnswer(
        payment,
        /** @type {never} */ ({ refundId: `${ref}-x` }),
        /** @type {never} */ (null),
      ),
    ).toEqual({ quiet: false, reminder: '' });
  });

  it('is quiet, with no reminder, for the same figures after recorded_elsewhere, while they still do not fit', async () => {
    const { payment, ref } = await answered({});
    /** @type {{ refundPending: number }} */ (/** @type {unknown} */ (payment)).refundPending =
      49000; // 1000 left: 2000 cannot be booked
    const data = /** @type {never} */ ({ refundId: ref, amount: 2000, currency: 'INR' });
    expect(await earlierAnswer(payment, data, /** @type {never} */ (null))).toEqual({
      quiet: true,
      reminder: '',
    });
  });

  it('is not quiet when the same figures fit the payment now', async () => {
    const { payment, ref } = await answered({});
    const data = /** @type {never} */ ({ refundId: ref, amount: 2000, currency: 'INR' });
    expect((await earlierAnswer(payment, data, /** @type {never} */ (null))).quiet).toBe(false);
  });

  it('names the day, the person, the outcome and the new figure when the report contradicts it', async () => {
    const { payment, ref } = await answered({ outcome: 'not_refunded' });
    const data = /** @type {never} */ ({ refundId: ref, amount: 1900, currency: 'INR' });
    const got = await earlierAnswer(payment, data, /** @type {never} */ (null));
    expect(got.quiet).toBe(false);
    expect(got.reminder).toBe(
      'The last review of this refund was closed on 2026-02-01 by sam@example.com as not_refunded, and the gateway now reports ₹19.00; ',
    );
  });

  it('says so plainly when the day, the person or the new amount is not known', async () => {
    const { payment, ref } = await answered({ outcome: 'not_refunded', resolvedBy: undefined });
    await ReconException.updateMany({ gatewayRef: ref }, { $unset: { resolvedAt: '' } });
    const data = /** @type {never} */ ({ refundId: ref, currency: 'INR' });
    const got = await earlierAnswer(payment, data, /** @type {never} */ (null));
    expect(got.reminder).toBe(
      'The last review of this refund was closed on an earlier day by someone as not_refunded, and the gateway now reports an unknown amount; ',
    );
  });
});
