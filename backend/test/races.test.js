// Races, 50 runs each: capture vs expiry, refund vs dispute, double refund. Every run must end in one legal outcome with a balanced ledger.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, event, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { Dispute } from '../src/models/dispute.js';
import { transition } from '../src/services/paymentStateMachine.js';
import { reserveRefund } from '../src/services/refundService.js';
import { getBalances } from '../src/services/ledgerService.js';

const RUNS = 50;
const A = 10000;
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/**
 * Runs two operations concurrently with a deterministic head start so BOTH orders happen across the runs: even runs start
 * `a` first, odd runs start `b` first, every tenth run starts them together (the true race), the rest give the leader 15 to 135 ms.
 * @template A, B @param {number} i @param {() => Promise<A>} a @param {() => Promise<B>} b
 */
const stagger = (i, a, b) => {
  const lead = (i % 10) * 15; // 0..135 ms: sweeps across the point where the slower side catches up
  const wait = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
  return Promise.allSettled([
    (i % 2 === 0 ? Promise.resolve() : wait(lead)).then(a),
    (i % 2 === 0 ? wait(lead) : Promise.resolve()).then(b),
  ]);
};

const balances = async (/** @type {string} */ merchantId) => {
  const all = await getBalances(merchantId);
  expect(all.balanced).toBe(true);
  return Object.fromEntries(all.accounts.map((a) => [a.account, a.balance]));
};

describe('capture vs expiry', () => {
  it(`${RUNS} runs: captured XOR expired-and-refunded, never both, never lost money`, async () => {
    const tally = { captured: 0, expired: 0 };
    for (let i = 0; i < RUNS; i++) {
      const m = await registerMerchant(app);
      const p = await pendingPayment(app, m.token, A);
      const [hook, expire] = await stagger(
        i,
        () => postWebhook(app, 'swiftpay', capturedEvent(p)),
        () => transition(m.merchantId, p.id, 'expired', { reason: 'race' }),
      );
      expect(hook.status).toBe('fulfilled');
      if (hook.status === 'fulfilled') expect(hook.value.status).toBe(200);
      const final = await Payment.findById(p.id);
      const b = await balances(m.merchantId);
      const refunds = await Refund.countDocuments({ paymentId: p.id });
      if (final?.status === 'captured') {
        tally.captured += 1;
        expect(expire.status, 'expiry must lose').toBe('rejected');
        expect([b.merchant_balance, refunds, b.refunds_payable]).toEqual([A, 0, 0]);
      } else {
        tally.expired += 1;
        expect(final?.status).toBe('expired');
        // Late capture (D69): the money is booked and refunded, the merchant is credited nothing.
        expect([b.merchant_balance ?? 0, refunds, b.refunds_payable]).toEqual([0, 1, A]);
      }
    }
    console.log(`capture vs expiry: ${JSON.stringify(tally)}`);
    // The test is only meaningful if both orders really happened.
    expect(Math.min(tally.captured, tally.expired)).toBeGreaterThanOrEqual(5);
  }, 300_000);
});

describe('refund vs dispute', () => {
  it(`${RUNS} runs: a refund and a dispute for the whole payment never both look clean`, async () => {
    const tally = { refundFirst: 0, disputeFirst: 0 };
    for (let i = 0; i < RUNS; i++) {
      const m = await registerMerchant(app);
      const p = await pendingPayment(app, m.token, A);
      await postWebhook(app, 'swiftpay', capturedEvent(p));
      const [refund, hook] = await stagger(
        i,
        () => reserveRefund(m.merchantId, p.id, A, 'race'),
        () =>
          postWebhook(
            app,
            'swiftpay',
            event('dispute.opened', {
              gatewayPaymentId: p.gatewayPaymentId,
              disputeId: `dp_${i}_${p.id}`,
              currency: 'INR',
              amount: A,
            }),
          ),
      );
      expect(hook.status).toBe('fulfilled');
      const dispute = await Dispute.findOne({ paymentId: p.id });
      expect(dispute, 'a dispute is a gateway fact: always booked').toBeTruthy();
      const refunds = await Refund.countDocuments({ paymentId: p.id });
      const payment = await Payment.findById(p.id);
      const b = await balances(m.merchantId);
      expect(payment?.disputedAmount).toBe(A);
      if (refund.status === 'fulfilled') {
        tally.refundFirst += 1;
        expect([refunds, dispute?.overcommitted]).toEqual([1, true]); // flagged for a human
        expect(payment?.refundPending).toBe(A);
        expect(b.merchant_balance).toBe(-A); // the merchant owes: visible, not hidden
      } else {
        tally.disputeFirst += 1;
        expect([refunds, dispute?.overcommitted]).toEqual([0, false]);
        expect(b.merchant_balance).toBe(0);
      }
      expect(b.disputes_held).toBe(A);
    }
    console.log(`refund vs dispute: ${JSON.stringify(tally)}`);
    expect(Math.min(tally.refundFirst, tally.disputeFirst)).toBeGreaterThanOrEqual(5);
  }, 300_000);
});

describe('double refund', () => {
  it(`${RUNS} runs: two concurrent full refunds with different keys, exactly one is accepted`, async () => {
    for (let i = 0; i < RUNS; i++) {
      const m = await registerMerchant(app);
      const p = await pendingPayment(app, m.token, A);
      await postWebhook(app, 'swiftpay', capturedEvent(p));
      const ask = (/** @type {string} */ key) =>
        request(app)
          .post(`/api/v1/payments/${p.id}/refunds`)
          .set('Authorization', `Bearer ${m.token}`)
          .set('Idempotency-Key', `${key}-${i}`)
          .send({ amount: A });
      const [x, y] = await Promise.all([ask('dbl-a'), ask('dbl-b')]);
      expect([x.status, y.status].sort()).toEqual([202, 400]);
      expect(await Refund.countDocuments({ paymentId: p.id })).toBe(1);
      expect((await Payment.findById(p.id))?.refundPending).toBe(A);
      expect((await balances(m.merchantId)).refunds_payable).toBe(A);
    }
  }, 300_000);
});
