// Refund API: partial/full flows, over-refund, idempotency, roles, gateway failure, and 50-way concurrency.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { User } from '../src/models/user.js';
import { createApp } from '../src/app.js';
import * as ledger from '../src/services/ledgerService.js';
import * as refundRepo from '../src/repositories/refundRepo.js';
import * as refundService from '../src/services/refundService.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

/** @type {import('express').Express} */
let app;
/** @type {import('../src/config.js').Config} */
let config;
beforeAll(async () => {
  ({ app, config } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
let keyN = 0;
const key = () => `rk-${Date.now()}-${keyN++}`;

/** A captured payment ready to refund. */
async function captured(amount = 100000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  return { ...m, payment };
}

const refund = (
  /** @type {string} */ token,
  /** @type {string} */ id,
  /** @type {object} */ body,
  /** @type {{ key?: string | null, app?: import('express').Express }} */ {
    key: k = key(),
    app: a = app,
  } = {},
) => {
  const r = request(a).post(`/api/v1/payments/${id}/refunds`).set(auth(token));
  return (k ? r.set('Idempotency-Key', k) : r).send(body);
};
/** The gateway confirming a refund, as the mock gateway does. */
const confirm = (
  /** @type {{gatewayPaymentId: string}} */ p,
  /** @type {string} */ refundId,
  /** @type {number} */ amount,
) =>
  postWebhook(
    app,
    'swiftpay',
    event('refund.processed', {
      currency: 'INR',
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: `gw_${refundId}`,
      reference: refundId,
      amount,
    }),
  );
const balances = async (/** @type {string} */ merchantId) =>
  Object.fromEntries(
    (await ledger.getBalances(merchantId)).accounts.map((a) => [a.account, a.balance]),
  );

describe('refund flow', () => {
  it('partial then full refund walks captured -> partially_refunded -> refunded', async () => {
    const { token, payment, merchantId } = await captured(100000);
    const first = await refund(token, payment.id, { amount: 30000, reason: 'damaged' });
    expect(first.status).toBe(202);
    expect(first.body.data.status).toBe('pending');
    // Reservation is visible immediately, status not yet changed.
    expect((await Payment.findById(payment.id))?.status).toBe('captured');
    expect((await balances(merchantId)).refunds_payable).toBe(30000);

    await confirm(payment, first.body.data.id, 30000);
    let p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount, p?.refundPending]).toEqual([
      'partially_refunded',
      30000,
      0,
    ]);

    const rest = await refund(token, payment.id, {}); // no amount = everything left
    expect(rest.status).toBe(202);
    expect(rest.body.data.amount).toBe(70000);
    await confirm(payment, rest.body.data.id, 70000);
    p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount]).toEqual(['refunded', 100000]);
    const b = await balances(merchantId);
    expect(b.refunds_payable).toBe(0);
    expect(b.merchant_balance).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    const detail = await request(app).get(`/api/v1/payments/${payment.id}`).set(auth(token));
    expect(detail.body.data.refunds).toHaveLength(2);
  });

  it('over-refund is 400 and changes nothing; refunding a pending payment is 409', async () => {
    const { token, payment, merchantId } = await captured(10000);
    const over = await refund(token, payment.id, { amount: 10001 });
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe('REFUND_EXCEEDS_CAPTURED');
    expect(await Refund.countDocuments({ paymentId: payment.id })).toBe(0);
    expect((await balances(merchantId)).refunds_payable).toBe(0);

    const m = await registerMerchant(app);
    const pending = await pendingPayment(app, m.token, 5000);
    const res = await refund(m.token, pending.id, { amount: 100 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_NOT_REFUNDABLE');
  });

  it('rejects decimals and requires the Idempotency-Key header', async () => {
    const { token, payment } = await captured(10000);
    expect((await refund(token, payment.id, { amount: 10.5 })).status).toBe(400);
    const none = await refund(token, payment.id, { amount: 100 }, { key: null });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('the same Idempotency-Key refunds once; a different body is 422', async () => {
    const { token, payment } = await captured(10000);
    const k = key();
    const a = await refund(token, payment.id, { amount: 4000 }, { key: k });
    const b = await refund(token, payment.id, { amount: 4000 }, { key: k });
    expect(b.body).toEqual(a.body);
    expect(await Refund.countDocuments({ paymentId: payment.id })).toBe(1);
    expect((await refund(token, payment.id, { amount: 4001 }, { key: k })).status).toBe(422);
  });

  it('viewer is 403, another merchant is 404', async () => {
    const { payment, merchantId } = await captured(10000);
    await User.create({
      merchantId,
      email: `v${Date.now()}@example.com`,
      passwordHash: await bcrypt.hash('correct-horse-1', 4),
      role: 'viewer',
    });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({
        email: (await User.findOne({ merchantId, role: 'viewer' }))?.email,
        password: 'correct-horse-1',
      });
    expect((await refund(login.body.data.accessToken, payment.id, { amount: 100 })).status).toBe(
      403,
    );
    const other = await registerMerchant(app);
    expect((await refund(other.token, payment.id, { amount: 100 })).status).toBe(404);
  });

  it('a gateway error releases the reservation: ledger reversed, capacity restored, 502', async () => {
    const { token, payment, merchantId } = await captured(20000);
    const failing = createApp(config, { gatewayClient: fakeGateway({ failRefunds: true }) });
    const res = await refund(token, payment.id, { amount: 5000 }, { app: failing });
    expect(res.status).toBe(502);
    const p = await Payment.findById(payment.id);
    expect(p?.refundPending).toBe(0);
    expect((await Refund.findOne({ paymentId: payment.id }))?.status).toBe('failed');
    const b = await balances(merchantId);
    expect(b.refunds_payable).toBe(0);
    expect(b.merchant_balance).toBe(20000);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    // The full amount is refundable again.
    expect((await refund(token, payment.id, { amount: 20000 })).status).toBe(202);
  });
});

describe('concurrency', () => {
  it('50 concurrent partial refunds summing to more than captured: only valid ones succeed', async () => {
    const { token, payment, merchantId } = await captured(100000);
    const results = await Promise.all(
      Array.from({ length: 50 }, () => refund(token, payment.id, { amount: 3000 })),
    );
    const accepted = results.filter((r) => r.status === 202);
    const rejected = results.filter((r) => r.status === 400);
    expect(accepted).toHaveLength(33); // 33 * 3000 = 99000 <= 100000 < 34 * 3000
    expect(rejected).toHaveLength(17);
    expect(rejected.every((r) => r.body.error.code === 'REFUND_EXCEEDS_CAPTURED')).toBe(true);

    let p = await Payment.findById(payment.id);
    expect([p?.refundPending, p?.refundedAmount]).toEqual([99000, 0]);
    expect((await balances(merchantId)).refunds_payable).toBe(99000);

    // The gateway confirms all accepted refunds at once.
    await Promise.all(accepted.map((r) => confirm(payment, r.body.data.id, 3000)));
    p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount, p?.refundPending]).toEqual([
      'partially_refunded',
      99000,
      0,
    ]);
    const b = await balances(merchantId);
    expect(b.refunds_payable).toBe(0);
    expect(b.merchant_balance).toBe(1000);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  }, 120000);

  it('50 concurrent refunds that sum to exactly the captured amount all succeed and end in refunded', async () => {
    const { token, payment, merchantId } = await captured(100000);
    const results = await Promise.all(
      Array.from({ length: 50 }, () => refund(token, payment.id, { amount: 2000 })),
    );
    expect(results.every((r) => r.status === 202)).toBe(true);
    // Fifty events hit one payment at once, so some lose a write conflict and answer 5xx. A real gateway redelivers the SAME
    // event until it gets a 200, so do that (same event id) and assert the end state, which must not depend on the retries.
    await Promise.all(
      results.map(async (r) => {
        const body = event('refund.processed', {
          currency: 'INR',
          gatewayPaymentId: payment.gatewayPaymentId,
          refundId: `gw_${r.body.data.id}`,
          reference: r.body.data.id,
          amount: 2000,
        });
        for (let i = 0; i < 30; i++) {
          if ((await postWebhook(app, 'swiftpay', body)).status === 200) return;
          await new Promise((r) => setTimeout(r, 25 * (i + 1) + Math.random() * 100)); // a gateway backs off between redeliveries
        }
        throw new Error('gateway gave up redelivering');
      }),
    );
    const p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount, p?.refundPending]).toEqual(['refunded', 100000, 0]);
    expect((await balances(merchantId)).merchant_balance).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    // Nothing more can be refunded.
    expect((await refund(token, payment.id, { amount: 1 })).status).toBe(409);
  }, 120000);
});

describe('ambiguous gateway outcomes and crash windows', () => {
  // The resolver scans every merchant's unsettled refunds, so earlier tests' leftovers must not leak in.
  beforeEach(async () => {
    await Refund.updateMany(
      { status: { $in: ['pending', 'unknown'] } },
      { $set: { status: 'failed' } },
    );
  });

  /** A refund request whose gateway call times out; returns handles for follow-up assertions. */
  async function timedOutRefund(
    /** @type {'timeout_after_processing' | 'timeout_before_processing'} */ mode,
  ) {
    const m = await captured(20000);
    const gw = fakeGateway();
    gw.setRefundMode(mode);
    const res = await refund(
      m.token,
      m.payment.id,
      { amount: 5000 },
      { app: createApp(config, { gatewayClient: gw }) },
    );
    return { ...m, gw, res };
  }

  it('timeout after the gateway processed: reservation is kept, status unknown, 202', async () => {
    const { res, payment, merchantId } = await timedOutRefund('timeout_after_processing');
    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe('unknown');
    expect((await Payment.findById(payment.id))?.refundPending).toBe(5000);
    expect((await balances(merchantId)).refunds_payable).toBe(5000);
  });

  it('a refund.processed webhook settles an unknown refund: books end correct', async () => {
    const { res, payment, merchantId } = await timedOutRefund('timeout_after_processing');
    expect((await confirm(payment, res.body.data.id, 5000)).status).toBe(200);
    const p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount, p?.refundPending]).toEqual([
      'partially_refunded',
      5000,
      0,
    ]);
    expect((await Refund.findById(res.body.data.id))?.status).toBe('processed');
    const b = await balances(merchantId);
    expect(b.refunds_payable).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('the resolver settles an unknown refund the gateway did process (no webhook arrived)', async () => {
    const { res, payment, merchantId, gw } = await timedOutRefund('timeout_after_processing');
    const summary = await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    expect(summary.settled).toBe(1);
    const p = await Payment.findById(payment.id);
    expect([p?.status, p?.refundedAmount, p?.refundPending]).toEqual([
      'partially_refunded',
      5000,
      0,
    ]);
    expect((await Refund.findById(res.body.data.id))?.status).toBe('processed');
    expect((await balances(merchantId)).refunds_payable).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    // A late webhook for the same refund changes nothing.
    await confirm(payment, res.body.data.id, 5000);
    expect((await Payment.findById(payment.id))?.refundedAmount).toBe(5000);
  });

  it('timeout before the gateway acted: resolver finds nothing, re-sends once with the same reference, then settles', async () => {
    const { res, payment, gw } = await timedOutRefund('timeout_before_processing');
    expect(gw.refunds.size).toBe(0);
    gw.setRefundMode('ok');
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    expect(gw.refunds.size).toBe(1);
    expect(gw.refunds.has(res.body.data.id)).toBe(true);
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    expect(gw.refunds.size).toBe(1);
    expect((await Refund.findById(res.body.data.id))?.status).toBe('processed');
    expect((await Payment.findById(payment.id))?.refundedAmount).toBe(5000);
  });

  it('a refund touched at instant T is stale again at T when the threshold is zero (inclusive boundary, same as payments)', async () => {
    const { res } = await timedOutRefund('timeout_before_processing');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      await refundRepo.touch(res.body.data.id);
      const stale = await refundRepo.listUnsettled(new Date(Date.now()), 500);
      expect(stale.map((r) => String(r._id))).toContain(res.body.data.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a definite rejection on re-send releases the reservation and keeps the ledger balanced', async () => {
    const { res, payment, merchantId, gw } = await timedOutRefund('timeout_before_processing');
    gw.setRefundMode('reject');
    const summary = await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    expect(summary.cancelled).toBe(1);
    expect((await Refund.findById(res.body.data.id))?.status).toBe('failed');
    expect((await Payment.findById(payment.id))?.refundPending).toBe(0);
    expect((await balances(merchantId)).refunds_payable).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('crash between reserve and gateway call: the worker re-sends the refund exactly once', async () => {
    const m = await captured(20000);
    const reserved = await refundService.reserveRefund(m.merchantId, m.payment.id, 7000); // process "dies" here
    const gw = fakeGateway();
    // Fresh reservations are left alone: the original request may still be in flight.
    expect((await resolveRefunds({ gatewayClient: gw, staleAfterMs: 60000 })).checked).toBe(0);
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    expect(gw.refunds.size).toBe(1);
    expect((await Refund.findById(reserved._id))?.status).toBe('processed');
    const p = await Payment.findById(m.payment.id);
    expect([p?.refundedAmount, p?.refundPending]).toEqual([7000, 0]);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });
});
