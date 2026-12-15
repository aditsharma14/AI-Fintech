// Refund service edges: which error each refusal is, what "refund the rest" means, and what cancelling a reservation undoes.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import * as refundService from '../src/services/refundService.js';
import * as refundRepo from '../src/repositories/refundRepo.js';
import * as paymentRepo from '../src/repositories/paymentRepo.js';
import * as ledger from '../src/services/ledgerService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

async function captured(amount = 10000) {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  return { merchantId: m.merchantId, paymentId: payment.id };
}
const deps = () => ({ gatewayClient: fakeGateway() });
const unknownId = () => String(new mongoose.Types.ObjectId());

describe('reserveRefund refusals', () => {
  it('an unknown payment is 404', async () => {
    const { merchantId } = await captured();
    await expect(
      refundService.reserveRefund(merchantId, unknownId(), 100, 'x'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('a payment that is not captured is 409 PAYMENT_NOT_REFUNDABLE and names its status', async () => {
    const m = await registerMerchant(app);
    const pending = await pendingPayment(app, m.token, 5000);
    const err = await refundService
      .reserveRefund(m.merchantId, pending.id, 100, 'x')
      .catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'PAYMENT_NOT_REFUNDABLE' });
    expect(err.message).toContain('pending');
  });

  it('refunding more than is left is 400 and says how much is left, counting refunds already paid and still pending', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await refundService.reserveRefund(merchantId, paymentId, 3000, 'first'); // pending: 3000
    await Payment.updateOne({ _id: paymentId }, { $set: { refundedAmount: 2000 } }); // plus 2000 already refunded
    const err = await refundService
      .reserveRefund(merchantId, paymentId, 6000, 'too much')
      .catch((e) => e);
    expect(err).toMatchObject({ status: 400, code: 'REFUND_EXCEEDS_CAPTURED' });
    expect(err.message).toContain('5000 paise left');
  });

  it('the refund view is a plain object without internals', async () => {
    const { merchantId, paymentId } = await captured();
    const r = await refundService.reserveRefund(merchantId, paymentId, 100, 'why');
    const view = refundService.refundView(r);
    expect(view).toMatchObject({ amount: 100, reason: 'why', status: 'pending' });
    expect(Object.keys(view)).not.toContain('merchantId');
  });
});

describe('requestRefund', () => {
  it('an unknown payment is 404', async () => {
    const { merchantId } = await captured();
    await expect(
      refundService.requestRefund(deps(), merchantId, unknownId(), {}),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('without an amount it refunds exactly what is left after refunds paid and pending', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await refundService.reserveRefund(merchantId, paymentId, 1500, 'pending one');
    await Payment.updateOne({ _id: paymentId }, { $set: { refundedAmount: 2500 } });
    const out = await refundService.requestRefund(deps(), merchantId, paymentId, {});
    expect(out.amount).toBe(6000);
  });

  it('with nothing left it is 400 REFUND_EXCEEDS_CAPTURED rather than a zero-value refund', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await refundService.reserveRefund(merchantId, paymentId, 10000, 'all of it');
    await expect(
      refundService.requestRefund(deps(), merchantId, paymentId, {}),
    ).rejects.toMatchObject({ code: 'REFUND_EXCEEDS_CAPTURED' });
  });
});

describe('cancelReservation', () => {
  it('frees the capacity, reverses the reservation posting and marks the refund failed', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    const before = await Payment.findById(paymentId).lean();
    expect(before?.refundPending).toBe(4000);
    await refundService.cancelReservation(merchantId, String(r._id));
    expect((await Payment.findById(paymentId).lean())?.refundPending).toBe(0);
    expect((await Refund.findById(r._id).lean())?.status).toBe('failed');
    expect((await ledger.getBalances(merchantId)).balanced).toBe(true);
    const entries = await ledger.listEntries(merchantId, { limit: 50 });
    expect(entries.entries.some((e) => e.reversalOf !== null)).toBe(true);
  });

  it('a refund a webhook already settled is left alone: no capacity released, no reversal', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    vi.spyOn(refundRepo, 'settle').mockResolvedValue(null);
    const release = vi.spyOn(paymentRepo, 'releaseRefundCapacity');
    const reverse = vi.spyOn(ledger, 'reverse');
    await refundService.cancelReservation(merchantId, String(r._id));
    expect(release).not.toHaveBeenCalled();
    expect(reverse).not.toHaveBeenCalled();
  });

  it('an orphan refund (no payment capacity was reserved) does not release capacity', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    vi.spyOn(refundRepo, 'settle').mockResolvedValue(
      /** @type {any} */ ({ orphan: true, paymentId, amount: 4000 }),
    );
    const release = vi.spyOn(paymentRepo, 'releaseRefundCapacity');
    await refundService.cancelReservation(merchantId, String(r._id));
    expect(release).not.toHaveBeenCalled();
  });

  it('when no reservation posting exists there is nothing to reverse', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    vi.spyOn(ledger, 'reverse');
    const find = vi
      .spyOn(await import('../src/repositories/ledgerRepo.js'), 'findByKey')
      .mockResolvedValue(null);
    await refundService.cancelReservation(merchantId, String(r._id));
    expect(find).toHaveBeenCalled();
    expect(ledger.reverse).not.toHaveBeenCalled();
  });
});
