// A capture that arrives after the payment expired must end in a defined, ledger-correct state (ADR D69: auto-refund).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Order } from '../src/models/order.js';
import { Refund } from '../src/models/refund.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { transition } from '../src/services/paymentStateMachine.js';
import * as ledger from '../src/services/ledgerService.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const balances = async (/** @type {string} */ merchantId) =>
  Object.fromEntries(
    (await ledger.getBalances(merchantId)).accounts.map((a) => [a.account, a.balance]),
  );

describe('capture after expiry (order NOT paid by anyone else)', () => {
  it('books the money, reserves a full refund, sends it, and ends with every account at zero', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 42500);
    await transition(m.merchantId, payment.id, 'expired', { reason: 'test_expired' });

    const late = capturedEvent(payment);
    const res = await postWebhook(app, 'swiftpay', late);
    expect(res.body.data.status).toBe('processed');
    expect((await WebhookEvent.findOne({ eventId: late.id }))?.note).toBe(
      'anomaly:late_capture_auto_refund',
    );

    const refunds = await Refund.find({ paymentId: payment.id });
    expect(refunds).toHaveLength(1);
    expect([refunds[0].amount, refunds[0].status, refunds[0].orphan]).toEqual([
      42500,
      'pending',
      true,
    ]);
    // Money received is on the books as a liability to the customer; the merchant is credited nothing.
    const reserved = await balances(m.merchantId);
    expect(reserved.gateway_receivable).toBe(42500);
    expect(reserved.refunds_payable).toBe(42500);
    expect(reserved.merchant_balance ?? 0).toBe(0);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);

    const gw = fakeGateway();
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    await resolveRefunds({ gatewayClient: gw, staleAfterMs: 0 });
    const done = await balances(m.merchantId);
    expect(done.refunds_payable).toBe(0);
    expect(done.gateway_receivable).toBe(0);
    expect((await Payment.findById(payment.id))?.status).toBe('expired'); // terminal status never rewritten
    expect((await Order.findById(payment.orderId))?.status).not.toBe('paid');
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });

  it('redelivery of the same late capture, or a second event id for it, refunds only once', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 10000);
    await transition(m.merchantId, payment.id, 'expired', { reason: 'test_expired' });
    await postWebhook(app, 'swiftpay', capturedEvent(payment, 'evt_late_1'));
    await postWebhook(app, 'swiftpay', capturedEvent(payment, 'evt_late_1'));
    await postWebhook(app, 'swiftpay', capturedEvent(payment, 'evt_late_2'));
    expect(await Refund.countDocuments({ paymentId: payment.id })).toBe(1);
    expect((await balances(m.merchantId)).refunds_payable).toBe(10000);
    expect((await ledger.getBalances(m.merchantId)).balanced).toBe(true);
  });
});
