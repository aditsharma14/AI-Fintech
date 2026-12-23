// Crash after every write step inside the capture and refund-settle transactions: nothing is half-applied, and the redelivered webhook applies exactly once.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { foldDeltas } from '../src/services/balanceCheckpoint.js';

/** Where to die: "<step>#<nth call>", checked after the real write succeeded. */
const crash = vi.hoisted(() => ({
  /** @type {string | null} */ at: null,
  /** @type {Record<string, number>} */ calls: {},
}));

/** @param {string} step @param {() => Promise<any>} run */
async function dieAfter(step, run) {
  const result = await run();
  crash.calls[step] = (crash.calls[step] ?? 0) + 1;
  if (crash.at === `${step}#${crash.calls[step]}`)
    throw new Error(`process died after ${crash.at}`);
  return result;
}

vi.mock('../src/repositories/paymentRepo.js', async (orig) => {
  const real = /** @type {any} */ (await orig());
  return {
    ...real,
    conditionalUpdate: (/** @type {any[]} */ ...a) =>
      dieAfter('payment.update', () => real.conditionalUpdate(...a)),
  };
});
vi.mock('../src/services/ledgerService.js', async (orig) => {
  const real = /** @type {any} */ (await orig());
  return {
    ...real,
    post: (/** @type {any[]} */ ...a) => dieAfter('ledger.post', () => real.post(...a)),
  };
});
vi.mock('../src/repositories/outboxRepo.js', async (orig) => {
  const real = /** @type {any} */ (await orig());
  return {
    ...real,
    add: (/** @type {any[]} */ ...a) => dieAfter('outbox.add', () => real.add(...a)),
  };
});
vi.mock('../src/repositories/orderRepo.js', async (orig) => {
  const real = /** @type {any} */ (await orig());
  return {
    ...real,
    markPaid: (/** @type {any[]} */ ...a) => dieAfter('order.markPaid', () => real.markPaid(...a)),
  };
});
vi.mock('../src/repositories/refundRepo.js', async (orig) => {
  const real = /** @type {any} */ (await orig());
  return {
    ...real,
    settle: (/** @type {any[]} */ ...a) => dieAfter('refund.settle', () => real.settle(...a)),
  };
});

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => {
  crash.at = null;
  crash.calls = {};
});

/** Arms a crash for the next transaction only. @param {string} at */
const arm = (at) => {
  crash.at = at;
  crash.calls = {};
};
const disarm = () => arm(/** @type {any} */ (null));

const CAPTURE_STEPS = [
  'payment.update#1',
  'ledger.post#1',
  'ledger.post#2',
  'outbox.add#1',
  'order.markPaid#1',
];
const REFUND_STEPS = ['refund.settle#1', 'payment.update#1', 'ledger.post#1', 'outbox.add#1'];

/** @param {string} paymentId */
const books = async (paymentId) => ({
  entries: await JournalEntry.countDocuments({ reference: paymentId }),
  outbox: await OutboxEvent.countDocuments({ aggregateId: paymentId }),
});

async function expectClean() {
  await foldDeltas();
  expect(await checkInvariants()).toEqual([]);
}

describe('crash between every pair of steps in capture', () => {
  it.each(CAPTURE_STEPS)(
    'dies after %s: nothing sticks, the redelivery captures once',
    async (step) => {
      const m = await registerMerchant(app);
      const payment = await pendingPayment(app, m.token, 64000);
      const before = await books(payment.id);
      const body = capturedEvent(payment);

      arm(step);
      const first = await postWebhook(app, 'swiftpay', body);
      expect(first.status).toBeGreaterThanOrEqual(500);
      expect((await Payment.findById(payment.id).lean())?.status).toBe('pending');
      expect(await books(payment.id)).toEqual(before);

      disarm();
      expect((await postWebhook(app, 'swiftpay', body)).status).toBe(200);
      expect((await Payment.findById(payment.id).lean())?.status).toBe('captured');
      expect(await JournalEntry.countDocuments({ reference: payment.id })).toBe(2);
      expect(
        await OutboxEvent.countDocuments({ aggregateId: payment.id, type: 'payment.captured' }),
      ).toBe(1);
      await expectClean();
    },
  );
});

describe('crash between every pair of steps in refund settlement', () => {
  it.each(REFUND_STEPS)(
    'dies after %s: the refund stays pending, the redelivery settles once',
    async (step) => {
      const m = await registerMerchant(app);
      const payment = await pendingPayment(app, m.token, 80000);
      await postWebhook(app, 'swiftpay', capturedEvent(payment));
      const asked = await request(app)
        .post(`/api/v1/payments/${payment.id}/refunds`)
        .set({ Authorization: `Bearer ${m.token}`, 'Idempotency-Key': `crash-${step}` })
        .send({ amount: 30000, reason: 'crash drill' });
      expect(asked.status).toBe(202);
      const refundId = asked.body.data.id;
      const before = await books(payment.id);
      const body = event('refund.processed', {
        currency: 'INR',
        gatewayPaymentId: payment.gatewayPaymentId,
        refundId: `gw_${refundId}`,
        reference: refundId,
        amount: 30000,
      });

      arm(step);
      const first = await postWebhook(app, 'swiftpay', body);
      expect(first.status).toBeGreaterThanOrEqual(500);
      expect((await Payment.findById(payment.id).lean())?.status).toBe('captured');
      expect((await Refund.findById(refundId).lean())?.status).toBe('pending');
      expect(await books(payment.id)).toEqual(before);

      disarm();
      expect((await postWebhook(app, 'swiftpay', body)).status).toBe(200);
      expect((await Payment.findById(payment.id).lean())?.status).toBe('partially_refunded');
      expect((await Refund.findById(refundId).lean())?.status).toBe('processed');
      expect(
        await JournalEntry.countDocuments({ idempotencyKey: `refund-settle:${refundId}` }),
      ).toBe(1);
      await expectClean();
    },
  );
});
