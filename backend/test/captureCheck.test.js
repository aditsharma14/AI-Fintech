// Every path that can book a capture checks the gateway's amount and currency against ours (ADR D84).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { readdirSync, readFileSync } from 'node:fs';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { pollPendingPayments } from '../src/workers/paymentPoller.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

const MIN = 60_000;
/** A pending 50000-paise INR payment old enough for the poller. */
async function stuck() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 50000, 'upislow');
  const past = new Date(Date.now() - 5 * MIN);
  await Payment.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(p.id) },
    { $set: { updatedAt: past, createdAt: past } },
  );
  return { ...m, p };
}
const books = (/** @type {string} */ id) => JournalEntry.countDocuments({ reference: id });
/** Expects the payment held, the exception open, and nothing booked. @param {{ id: string }} p @param {string} note */
async function expectHeld(p, note) {
  const row = await Payment.findById(p.id).lean();
  expect(row?.status).toBe('pending');
  expect(row?.captureHold?.reason).toBe(note);
  const ex = await ReconException.findOne({ reference: p.id, reason: 'capture_mismatch' }).lean();
  expect(ex?.status).toBe('open');
  expect(await books(p.id)).toBe(0);
}

describe('poller capture check', () => {
  const cases = /** @type {const} */ ([
    ['a smaller amount', { amount: 100, currency: 'INR' }],
    ['another currency', { amount: 50000, currency: 'USD' }],
    ['no amount', { currency: 'INR' }],
    ['no currency', { amount: 50000 }],
  ]);
  for (const [label, seen] of cases) {
    it(`does not book a capture reported with ${label}; it holds it for a human`, async () => {
      const { p } = await stuck();
      gateway.setStatus(p.gatewayPaymentId, 'captured');
      gateway.setObserved(p.gatewayPaymentId, seen);
      await pollPendingPayments({ gatewayClient: gateway });
      await expectHeld(p, 'capture_mismatch');
    });
  }

  it('a held payment is never expired by the poller, even when it is past 15 minutes', async () => {
    const { p } = await stuck();
    gateway.setStatus(p.gatewayPaymentId, 'captured');
    gateway.setObserved(p.gatewayPaymentId, { amount: 100, currency: 'INR' });
    await pollPendingPayments({ gatewayClient: gateway });
    const old = new Date(Date.now() - 60 * MIN);
    await Payment.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(p.id) },
      { $set: { updatedAt: old, createdAt: old } },
    );
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(p.id))?.status).toBe('pending');
  });

  it('still books a matching capture', async () => {
    const { p } = await stuck();
    gateway.setStatus(p.gatewayPaymentId, 'captured');
    await pollPendingPayments({ gatewayClient: gateway });
    expect((await Payment.findById(p.id))?.status).toBe('captured');
    expect(await books(p.id)).toBe(2);
  });
});

describe('webhook capture check', () => {
  it('holds a mismatched capture for a human, like the poller', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 50000);
    await postWebhook(
      app,
      'swiftpay',
      event('payment.captured', {
        gatewayPaymentId: p.gatewayPaymentId,
        reference: p.id,
        amount: 100,
        currency: 'INR',
      }),
    );
    await expectHeld(p, 'capture_mismatch');
  });

  it('treats a capture without a currency as a mismatch, not a pass', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 50000);
    await postWebhook(
      app,
      'swiftpay',
      event('payment.captured', {
        gatewayPaymentId: p.gatewayPaymentId,
        reference: p.id,
        amount: 50000,
      }),
    );
    await expectHeld(p, 'capture_mismatch');
  });
});

describe('no path skips the check', () => {
  /** Every source file under a folder of src, in sub-folders too, with its text. @param {string} dir @returns {string[][]} */
  const files = (dir) =>
    readdirSync(new URL(`../src/${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? files(`${dir}/${e.name}`)
        : [
            [
              `${dir}/${e.name}`,
              readFileSync(new URL(`../src/${dir}/${e.name}`, import.meta.url), 'utf8'),
            ],
          ],
    );
  const all = ['services', 'workers', 'routes', 'lib', 'repositories'].flatMap(files);

  it("only the settlement capture step moves a payment to 'captured'", () => {
    const offenders = all
      .filter(([name]) => name !== 'services/settlement/capture.js')
      .filter(([, src]) => /transition\([^)]*['"]captured['"]/s.test(src))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it('every caller of settlement.capture passes what the gateway reported', () => {
    const calls = all.flatMap(([name, src]) =>
      [...src.matchAll(/settlement\.capture\(([^)]*)\)/g)].map((m) => [name, m[1]]),
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, args] of calls) expect(args.split(',').length).toBeGreaterThanOrEqual(3);
  });
});
