// Disputes: opened, won, lost. Balanced postings, legal transitions, refund capacity, idempotence, tenancy (D71).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Dispute } from '../src/models/dispute.js';
import { Account } from '../src/models/account.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import * as ledger from '../src/services/ledgerService.js';
import { transition } from '../src/services/paymentStateMachine.js';
import { reserveRefund } from '../src/services/refundService.js';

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

/** @param {number} [amount] a captured payment of a fresh merchant */
async function captured(amount = 100000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  return { ...m, payment };
}

/** @param {{ gatewayPaymentId: string }} p @param {'opened'|'won'|'lost'} kind @param {number} amount @param {string} [id] */
const disputeEvent = (p, kind, amount, id) =>
  event(
    `dispute.${kind}`,
    {
      gatewayPaymentId: p.gatewayPaymentId,
      disputeId: `dp_${p.gatewayPaymentId}`,
      currency: 'INR',
      amount,
    },
    id,
  );

describe('dispute lifecycle postings', () => {
  it('opened holds the money: Dr merchant_balance / Cr disputes_held, balanced, refund capacity shrinks', async () => {
    const { payment, merchantId } = await captured(100000);
    const res = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 40000));
    expect(res.body.data.status).toBe('processed');
    const b = await balances(merchantId);
    expect([b.merchant_balance, b.disputes_held]).toEqual([60000, 40000]);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    const d = await Dispute.findOne({ paymentId: payment.id });
    expect([d?.status, d?.amount]).toEqual(['opened', 40000]);
    expect((await Payment.findById(payment.id))?.disputedAmount).toBe(40000);
    await expect(reserveRefund(merchantId, payment.id, 60001)).rejects.toMatchObject({
      code: 'REFUND_EXCEEDS_CAPTURED',
    });
    await expect(reserveRefund(merchantId, payment.id, 60000)).resolves.toBeTruthy();
  });

  it('won releases the hold and restores refund capacity; the merchant ends where it started', async () => {
    const { payment, merchantId } = await captured(100000);
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 40000));
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'won', 40000));
    const b = await balances(merchantId);
    expect([b.merchant_balance, b.disputes_held]).toEqual([100000, 0]);
    expect((await Dispute.findOne({ paymentId: payment.id }))?.status).toBe('won');
    expect((await Payment.findById(payment.id))?.disputedAmount).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('lost gives the money to the cardholder: Dr disputes_held / Cr gateway_receivable; capacity stays reduced', async () => {
    const { payment, merchantId } = await captured(100000);
    const before = (await balances(merchantId)).gateway_receivable;
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 40000));
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'lost', 40000));
    const b = await balances(merchantId);
    expect([b.merchant_balance, b.disputes_held, b.gateway_receivable]).toEqual([
      60000,
      0,
      before - 40000,
    ]);
    expect((await Dispute.findOne({ paymentId: payment.id }))?.status).toBe('lost');
    expect((await Payment.findById(payment.id))?.disputedAmount).toBe(40000);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });
});

describe('legal transitions and idempotence', () => {
  it('a closed dispute cannot be reopened or flipped; redelivery and a second event id change nothing', async () => {
    const { payment, merchantId } = await captured();
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 5000, 'e_open'));
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 5000, 'e_open'));
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 5000, 'e_open_again'));
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'lost', 5000, 'e_lost'));
    const flip = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'won', 5000, 'e_won'));
    expect(flip.body.data.status).toBe('ignored');
    expect((await WebhookEvent.findOne({ eventId: 'e_won' }))?.note).toBe('anomaly:dispute_closed');
    expect(await Dispute.countDocuments({ paymentId: payment.id })).toBe(1);
    expect((await Dispute.findOne({ paymentId: payment.id }))?.status).toBe('lost');
    // capture (2 entries) + open (1) + lost (1)
    expect(await JournalEntry.countDocuments({ merchantId })).toBe(4);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('won or lost before opened is stored and applied after the open arrives (reordering)', async () => {
    const { payment, merchantId } = await captured();
    const early = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'lost', 7000, 'e_l'));
    expect(early.body.data.status).toBe('deferred');
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 7000, 'e_o'));
    expect((await Dispute.findOne({ paymentId: payment.id }))?.status).toBe('lost');
    expect((await balances(merchantId)).disputes_held).toBe(0);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });

  it('a dispute larger than the payment, or on a payment never captured, books nothing', async () => {
    const { payment, merchantId } = await captured(10000);
    const big = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 10001, 'e_big'));
    expect(big.body.data.status).toBe('ignored');
    expect((await WebhookEvent.findOne({ eventId: 'e_big' }))?.note).toBe(
      'anomaly:dispute_amount_exceeds_payment',
    );
    const pending = await pendingPayment(app, (await registerMerchant(app)).token, 5000);
    const res = await postWebhook(app, 'swiftpay', disputeEvent(pending, 'opened', 100, 'e_p'));
    expect(res.body.data.status).toBe('deferred');
    expect(await Dispute.countDocuments({})).toBe(
      await Dispute.countDocuments({ paymentId: { $ne: pending.id } }),
    );
    expect(await JournalEntry.countDocuments({ merchantId })).toBe(2);
  });

  it('a dispute that opens on money already committed to refunds is booked (a fact) and flagged', async () => {
    const { payment, merchantId } = await captured(100000);
    await reserveRefund(merchantId, payment.id, 90000);
    const res = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 50000, 'e_oc'));
    expect(res.body.data.status).toBe('processed');
    expect((await Dispute.findOne({ paymentId: payment.id }))?.overcommitted).toBe(true);
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
  });
});

describe('tenancy and old merchants', () => {
  it("merchant B's payment cannot close merchant A's dispute by quoting its id", async () => {
    const a = await captured(20000);
    const b = await captured(30000);
    await postWebhook(app, 'swiftpay', disputeEvent(a.payment, 'opened', 20000, 'e_a'));
    const own = `dp_${a.payment.gatewayPaymentId}`;
    const quoting = event(
      'dispute.lost',
      {
        gatewayPaymentId: b.payment.gatewayPaymentId,
        disputeId: own,
        currency: 'INR',
        amount: 20000,
      },
      'e_x',
    );
    const res = await postWebhook(app, 'swiftpay', quoting);
    expect(res.body.data.status).toBe('deferred');
    expect((await Dispute.findOne({ merchantId: a.merchantId }))?.status).toBe('opened');
    expect((await balances(a.merchantId)).disputes_held).toBe(20000);
    expect((await balances(b.merchantId)).disputes_held).toBe(0);
    expect((await balances(b.merchantId)).merchant_balance).toBe(30000);
  });

  it('a merchant created before disputes existed (no disputes_held account) still balances', async () => {
    const { payment, merchantId } = await captured();
    await Account.deleteOne({ merchantId, code: 'disputes_held' });
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 1000, 'e_old'));
    const all = await ledger.getBalances(merchantId);
    expect(all.accounts.find((x) => x.account === 'disputes_held')?.balance).toBe(1000);
    expect(all.balanced).toBe(true);
  });
});

describe('malformed and impossible disputes book nothing', () => {
  it('bad amount or id is an anomaly; a dispute on an expired payment is an anomaly; a close without an id waits', async () => {
    const { payment, merchantId } = await captured();
    const bad = disputeEvent(payment, 'opened', 0, 'e_zero');
    expect((await postWebhook(app, 'swiftpay', bad)).body.data.status).toBe('ignored');
    expect((await WebhookEvent.findOne({ eventId: 'e_zero' }))?.note).toBe(
      'anomaly:dispute_malformed',
    );
    const noId = event('dispute.opened', { gatewayPaymentId: payment.gatewayPaymentId, amount: 5 });
    expect((await postWebhook(app, 'swiftpay', noId)).body.data.status).toBe('ignored');
    const noIdClose = event('dispute.won', {
      gatewayPaymentId: payment.gatewayPaymentId,
      amount: 5,
    });
    expect((await postWebhook(app, 'swiftpay', noIdClose)).body.data.status).toBe('deferred');
    expect(await Dispute.countDocuments({ merchantId })).toBe(0);

    const m = await registerMerchant(app);
    const dead = await pendingPayment(app, m.token, 5000);
    await transition(m.merchantId, dead.id, 'expired', { reason: 'test_expired' });
    const res = await postWebhook(app, 'swiftpay', disputeEvent(dead, 'opened', 100, 'e_exp'));
    expect(res.body.data.status).toBe('ignored');
    expect((await WebhookEvent.findOne({ eventId: 'e_exp' }))?.note).toBe(
      'anomaly:dispute_on_expired',
    );
    expect(await JournalEntry.countDocuments({ merchantId: m.merchantId })).toBe(0);
  });

  it('a close with the wrong amount is an anomaly and changes nothing', async () => {
    const { payment, merchantId } = await captured();
    await postWebhook(app, 'swiftpay', disputeEvent(payment, 'opened', 5000, 'e_o2'));
    const res = await postWebhook(app, 'swiftpay', disputeEvent(payment, 'lost', 4999, 'e_l2'));
    expect(res.body.data.status).toBe('ignored');
    expect((await Dispute.findOne({ merchantId }))?.status).toBe('opened');
    expect((await balances(merchantId)).disputes_held).toBe(5000);
  });
});
