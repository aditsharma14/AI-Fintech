// Whole-class tests for the bugs the planted-bug run missed: the order a list is read in, who can touch a row, and a write that must lose a race.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { refundableLeft } from '../src/lib/money.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import * as paymentRepo from '../src/repositories/paymentRepo.js';
import * as refundRepo from '../src/repositories/refundRepo.js';
import * as orderRepo from '../src/repositories/orderRepo.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
/** @type {import('mongoose').ClientSession} */
let session;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
  session = await mongoose.startSession();
});
afterAll(async () => {
  await session.endSession();
  await stopTestApp();
});

const oid = (/** @type {string} */ id) => new mongoose.Types.ObjectId(id);

async function captured(amount = 50000) {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, p, auth: { Authorization: `Bearer ${m.token}` } };
}

/** @param {{ m: { merchantId: string }, p: { id: string }, auth: Record<string, string> }} c @param {number} amount */
const refund = (c, amount) =>
  request(app)
    .post(`/api/v1/payments/${c.p.id}/refunds`)
    .set(c.auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount });

describe('what a payment can still refund subtracts every claim on it', () => {
  const base = { amount: 1000, refundedAmount: 0, refundPending: 0, disputedAmount: 0 };
  it.each([
    ['refundedAmount', 100],
    ['refundPending', 200],
    ['disputedAmount', 300],
  ])('%s lowers it by exactly its value', (field, value) => {
    expect(refundableLeft({ ...base, [field]: value })).toBe(1000 - value);
  });
  it('treats a missing claim as nothing', () => {
    expect(refundableLeft({ amount: 1000 })).toBe(1000);
  });
});

describe('a person or a worker reads a list in the order it promises', () => {
  it('a payment lists its refunds newest first', async () => {
    const c = await captured();
    await refund(c, 1000);
    await refund(c, 2000);
    await refund(c, 3000);
    const rows = await refundRepo.listForPayment(c.m.merchantId, c.p.id);
    expect(rows.map((r) => r.amount)).toEqual([3000, 2000, 1000]);
  });

  it('the resolver is handed the refund that has waited longest first', async () => {
    const c = await captured();
    /** @type {string[]} */
    const ids = [];
    for (const amount of [1000, 2000, 3000]) {
      const res = await refund(c, amount);
      ids.push(res.body.data.id);
    }
    const day = 86_400_000;
    const ages = [2 * day, 3 * day, day]; // the second has waited longest
    for (const [i, id] of ids.entries()) {
      await Refund.collection.updateOne(
        { _id: oid(id) },
        { $set: { status: 'unknown', updatedAt: new Date(Date.now() - ages[i]) } },
      );
    }
    const rows = await refundRepo.listUnsettled(new Date(), 100);
    const mine = rows.filter((r) => ids.includes(String(r._id))).map((r) => String(r._id));
    expect(mine).toEqual([ids[1], ids[0], ids[2]]);
  });

  it('the poller gets the oldest pending payment first and never one held for review', async () => {
    const m = await registerMerchant(app);
    /** @type {Awaited<ReturnType<typeof pendingPayment>>[]} */
    const made = [];
    for (let i = 0; i < 3; i += 1) made.push(await pendingPayment(app, m.token, 1000 + i));
    const hour = 3_600_000;
    const stamps = [2 * hour, 5 * hour, 3 * hour];
    for (const [i, p] of made.entries()) {
      await Payment.collection.updateOne(
        { _id: oid(p.id) },
        { $set: { updatedAt: new Date(Date.now() - stamps[i]) } },
      );
    }
    await Payment.collection.updateOne(
      { _id: oid(made[2].id) },
      { $set: { captureHold: { reason: 'capture_mismatch', at: new Date() } } },
    );
    const rows = await paymentRepo.listPendingOlderThan(new Date(Date.now() - hour), 100);
    const mine = rows
      .filter((r) => made.some((p) => p.id === String(r._id)))
      .map((r) => String(r._id));
    expect(mine).toEqual([made[1].id, made[0].id]);
  });
});

describe('another merchant cannot touch a payment through any repository function', () => {
  it('finds, lists, reserves and releases nothing', async () => {
    const c = await captured();
    const other = (await registerMerchant(app)).merchantId;
    expect(await paymentRepo.findById(other, c.p.id)).toBeNull();
    expect(
      (await paymentRepo.list(other, {}, 50, undefined)).map((p) => String(p._id)),
    ).not.toContain(c.p.id);
    expect(await paymentRepo.reserveRefundCapacity(other, c.p.id, 100, session)).toBeNull();
    expect(await paymentRepo.releaseRefundCapacity(other, c.p.id, 100, session)).toBeNull();
    const row = await Payment.findById(c.p.id).lean();
    expect(row?.refundPending ?? 0).toBe(0);
  });

  it('the owner can reserve and release the same amount', async () => {
    const c = await captured();
    expect(
      await paymentRepo.reserveRefundCapacity(c.m.merchantId, c.p.id, 100, session),
    ).not.toBeNull();
    const back = await paymentRepo.releaseRefundCapacity(c.m.merchantId, c.p.id, 100, session);
    expect(back?.refundPending).toBe(0);
  });
});

describe('a write that must win a race, loses it the second time', () => {
  it('a transition read at version N applies once; the same read applied again finds nothing', async () => {
    const c = await captured();
    const p = await paymentRepo.findById(c.m.merchantId, c.p.id);
    const change = {
      merchantId: c.m.merchantId,
      id: c.p.id,
      fromStatus: String(p?.status),
      version: Number(p?.version),
      set: { refundedAmount: 100 },
      history: { from: 'captured', to: 'captured', at: new Date(), reason: 'race' },
    };
    expect(await paymentRepo.conditionalUpdate(change, session)).not.toBeNull();
    // Same status, but the version has moved on: a second writer holding the old read must lose.
    expect(await paymentRepo.conditionalUpdate(change, session)).toBeNull();
  });

  it('an order is marked paid once, then the answer is no', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 1000);
    expect(await orderRepo.markPaid(m.merchantId, p.orderId, session)).toBe(true);
    expect(await orderRepo.markPaid(m.merchantId, p.orderId, session)).toBe(false);
  });
});
