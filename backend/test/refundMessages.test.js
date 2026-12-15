// Refund service: the exact words of each refusal, the partially_refunded rule, the command outcomes recorded and the
// bookkeeping of an orphan refund and of a cancelled reservation.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { GatewayError } from '../src/lib/errors.js';
import * as refundService from '../src/services/refundService.js';
import * as commands from '../src/services/gatewayCommands.js';
import * as ledgerRepo from '../src/repositories/ledgerRepo.js';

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
  return { merchantId: m.merchantId, paymentId: payment.id, payment };
}
const unknownId = () => String(new mongoose.Types.ObjectId());

describe('refusal wording', () => {
  it('names the problem: unknown payment, nothing left, not refundable', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await expect(
      refundService.reserveRefund(merchantId, unknownId(), 100, 'x'),
    ).rejects.toMatchObject({ status: 404, message: 'Payment not found' });
    await expect(
      refundService.requestRefund({ gatewayClient: fakeGateway() }, merchantId, unknownId(), {}),
    ).rejects.toMatchObject({ status: 404, message: 'Payment not found' });
    await refundService.reserveRefund(merchantId, paymentId, 10000, 'all');
    await expect(
      refundService.requestRefund({ gatewayClient: fakeGateway() }, merchantId, paymentId, {}),
    ).rejects.toMatchObject({
      status: 400,
      code: 'REFUND_EXCEEDS_CAPTURED',
      message: 'Nothing left to refund',
    });
  });

  it('a partially refunded payment is still refundable: asking for too much is 400, not 409', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await Payment.updateOne(
      { _id: paymentId },
      { status: 'partially_refunded', refundedAmount: 4000 },
    );
    await expect(
      refundService.reserveRefund(merchantId, paymentId, 7000, 'x'),
    ).rejects.toMatchObject({ status: 400, code: 'REFUND_EXCEEDS_CAPTURED' });
    await expect(
      refundService.reserveRefund(merchantId, paymentId, 6000, 'x'),
    ).resolves.toBeTruthy();
  });

  it('a failed payment is 409 and the message says so', async () => {
    const { merchantId, paymentId } = await captured(10000);
    await Payment.updateOne({ _id: paymentId }, { status: 'failed' });
    await expect(
      refundService.reserveRefund(merchantId, paymentId, 100, 'x'),
    ).rejects.toMatchObject({ status: 409, message: 'Payment is failed and cannot be refunded' });
  });
});

describe('command outcomes', () => {
  it('records sent when the gateway accepts and unknown when it times out', async () => {
    const record = vi.spyOn(commands, 'recordOutcome');
    const a = await captured(10000);
    const sent = await refundService.requestRefund(
      { gatewayClient: fakeGateway() },
      a.merchantId,
      a.paymentId,
      { amount: 1000 },
    );
    expect(record).toHaveBeenCalledWith('create_refund', sent.id, 'sent');
    record.mockClear();
    const b = await captured(10000);
    const failing = {
      ...fakeGateway(),
      createRefund: async () => {
        throw new GatewayError('unknown');
      },
    };
    const out = await refundService.requestRefund(
      { gatewayClient: /** @type {any} */ (failing) },
      b.merchantId,
      b.paymentId,
      { amount: 1000 },
    );
    expect(record).toHaveBeenCalledWith('create_refund', out.id, 'unknown');
  });
});

describe('bookkeeping', () => {
  it('an orphan refund is a pending full refund of an auto-reason with a keyed reservation posting', async () => {
    const { merchantId, payment } = await captured(10000);
    const row = await Payment.findById(payment.id).lean();
    const session = await mongoose.startSession();
    /** @type {any} */
    let refund;
    try {
      await session.withTransaction(async () => {
        refund = await refundService.reserveOrphanRefundIn(session, /** @type {any} */ (row));
      });
    } finally {
      await session.endSession();
    }
    expect(refund.reason).toBe('auto: duplicate capture on paid order');
    expect(refund.amount).toBe(10000);
    expect(refund.orphan).toBe(true);
    const entry = await ledgerRepo.findByKey(merchantId, `refund-reserve:${refund._id}`);
    expect(entry?.reference).toBe(String(payment.id));
  });

  it('cancelling a reservation books the reversal with the reason', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const r = await refundService.reserveRefund(merchantId, paymentId, 4000, 'x');
    const original = await ledgerRepo.findByKey(merchantId, `refund-reserve:${r._id}`);
    expect(original?.reference).toBe(paymentId);
    await refundService.cancelReservation(merchantId, String(r._id));
    const reversal = await JournalEntry.findOne({ reversalOf: original?._id }).lean();
    expect(reversal?.reason).toBe('gateway rejected refund');
  });

  it('the reservation session is always released, even when the transaction fails', async () => {
    const { merchantId, paymentId } = await captured(10000);
    const ended = vi.spyOn(mongoose.mongo.ClientSession.prototype, 'endSession');
    await expect(
      refundService.reserveRefund(merchantId, paymentId, 99999999, 'x'),
    ).rejects.toBeTruthy();
    expect(ended).toHaveBeenCalled();
    ended.mockClear();
    await refundService.cancelReservation(merchantId, unknownId()).catch(() => {});
    expect(ended).toHaveBeenCalled();
  });
});
