// What the webhook handler records when it cannot book what the gateway says: the exception's words, figures and payment, and which events are plain repeats (pins webhookService for the mutation floor, audit round 4).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { retryDueEvents } from '../src/services/webhookService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function captured() {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, p };
}
/** @param {{ gatewayPaymentId: string }} p @param {Record<string, unknown>} data */
const refundEvent = (p, data) =>
  event('refund.processed', { gatewayPaymentId: p.gatewayPaymentId, currency: 'INR', ...data });
const exceptionFor = (
  /** @type {string} */ reference,
  /** @type {'refund_unknown' | 'refund_repeated' | 'refund_after_release'} */ reason,
) =>
  // A review is keyed by our refund (or the reference the gateway named) and, for a refund we did not ask for, the gateway's id after a colon.
  ReconException.findOne({ reference: new RegExp(`^${reference}(:|$)`), reason }).lean();
const noteOf = async (/** @type {string} */ id) => WebhookEvent.findOne({ eventId: id }).lean();

describe('a refund event that matches none of our refunds', () => {
  it('opens refund_unknown naming the payment, the gateway id and its figure', async () => {
    const { p } = await captured();
    const reference = String(new mongoose.Types.ObjectId());
    const ev = refundEvent(p, { refundId: 'gwr_seen', reference, amount: 20000 });
    await postWebhook(app, 'swiftpay', ev);
    expect(await noteOf(ev.id)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:refund_unknown',
    });
    const ex = await exceptionFor(reference, 'refund_unknown');
    expect(ex).toMatchObject({
      status: 'open',
      note: 'the gateway reports a refund that none of our refunds match',
      gatewayRef: 'gwr_seen',
      actual: 20000,
    });
    expect(String(ex?.paymentId)).toBe(p.id);
    expect(ex?.expected).toBeUndefined();
  });

  it('records no gateway id and no figure the gateway did not send as numbers', async () => {
    const { p } = await captured();
    const reference = String(new mongoose.Types.ObjectId());
    await postWebhook(app, 'swiftpay', refundEvent(p, { reference, amount: '20000' }));
    const ex = await exceptionFor(reference, 'refund_unknown');
    expect(ex?.gatewayRef).toBeUndefined();
    expect(ex?.actual).toBeUndefined();
  });
});

describe('a refund event for a refund already processed', () => {
  /** A processed refund of 20000 whose gateway id is `stored`. @param {string | undefined} stored */
  async function processed(stored) {
    const { m, p } = await captured();
    const refund = await Refund.create({
      merchantId: m.merchantId,
      paymentId: p.id,
      amount: 20000,
      status: 'processed',
      gatewayRefundId: stored,
    });
    await Payment.updateOne(
      { _id: p.id },
      { $set: { status: 'partially_refunded', refundedAmount: 20000 } },
    );
    const send = (/** @type {Record<string, unknown>} */ data) =>
      postWebhook(
        app,
        'swiftpay',
        refundEvent(p, { reference: String(refund._id), amount: 20000, ...data }),
      );
    return { p, refund, send };
  }

  it('reported again with another id is refund_repeated, in words', async () => {
    const { refund, send, p } = await processed('gwr_first');
    const ev = refundEvent(p, {
      reference: String(refund._id),
      refundId: 'gwr_second',
      amount: 20000,
    });
    await postWebhook(app, 'swiftpay', ev);
    expect((await noteOf(ev.id))?.note).toBe('anomaly:refund_repeated');
    expect((await exceptionFor(String(refund._id), 'refund_repeated'))?.note).toBe(
      'the gateway reports this refund again with another id or other figures: it may have refunded twice',
    );
    void send;
  });

  it('reported again with another currency is refund_repeated', async () => {
    const { refund, send } = await processed('gwr_first');
    await send({ refundId: 'gwr_first', currency: 'USD' });
    expect(await exceptionFor(String(refund._id), 'refund_repeated')).toBeTruthy();
  });

  it('with the same id and figures is a plain repeat, also when the payment has no currency field', async () => {
    const { p, refund, send } = await processed('gwr_first');
    await Payment.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(p.id) },
      { $unset: { currency: '' } },
    );
    const res = await send({ refundId: 'gwr_first' });
    expect(res.status).toBe(200);
    expect(await exceptionFor(String(refund._id), 'refund_repeated')).toBeNull();
  });

  it('settled by a person ("manual:") or with no gateway id on file, the real event is a plain repeat', async () => {
    for (const stored of ['manual:abc', undefined]) {
      const { refund, send } = await processed(stored);
      await send({ refundId: 'gwr_real' });
      expect(await exceptionFor(String(refund._id), 'refund_repeated')).toBeNull();
    }
  });
});

describe('a refund the gateway confirms after we released it', () => {
  /** @param {{ refunded?: number, pending?: number, disputed?: number }} books @param {number} amount */
  async function released(books, amount) {
    const { m, p } = await captured();
    await Payment.updateOne(
      { _id: p.id },
      {
        $set: {
          refundedAmount: books.refunded ?? 0,
          refundPending: books.pending ?? 0,
          disputedAmount: books.disputed ?? 0,
        },
      },
    );
    const refund = await Refund.create({
      merchantId: m.merchantId,
      paymentId: p.id,
      amount,
      status: 'failed',
    });
    await postWebhook(
      app,
      'swiftpay',
      refundEvent(p, { reference: String(refund._id), refundId: 'gwr_late', amount }),
    );
    return exceptionFor(String(refund._id), 'refund_after_release');
  }

  it('says it can be booked when the payment can still take it, exactly up to what is left', async () => {
    const ex = await released({ refunded: 10000, pending: 5000, disputed: 7000 }, 28000);
    expect(ex?.note).toBe(
      'the gateway confirmed a refund we had released or seen rejected: we asked for 28000 INR, the gateway made 28000 INR; it can be booked',
    );
    expect(ex).toMatchObject({ expected: 28000, actual: 28000, gatewayRef: 'gwr_late' });
  });

  it('says how much is left when it cannot', async () => {
    const ex = await released({ refunded: 10000, pending: 5000, disputed: 7000 }, 28001);
    expect(ex?.note).toBe(
      'the gateway confirmed a refund we had released or seen rejected: we asked for 28001 INR, the gateway made 28001 INR; the payment was refunded again and only 28000 paise is refundable, so it cannot be booked as a refund',
    );
  });
});

describe('a refund the gateway reports with other figures than ours', () => {
  it('is answered as a mismatch and held', async () => {
    const { m, p } = await captured();
    const refund = await Refund.create({
      merchantId: m.merchantId,
      paymentId: p.id,
      amount: 20000,
      status: 'pending',
    });
    const ev = refundEvent(p, { reference: String(refund._id), refundId: 'gwr_x', amount: 5 });
    await postWebhook(app, 'swiftpay', ev);
    expect(await noteOf(ev.id)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:refund_mismatch',
    });
  });
});

describe('a capture after the payment failed or expired', () => {
  it('reserves the automatic refund with the reason that says which', async () => {
    for (const [how, reason] of [
      ['failed', 'auto: capture after failure'],
      ['expired', 'auto: capture after expiry'],
    ]) {
      const m = await registerMerchant(app);
      const p = await pendingPayment(app, m.token, 50000);
      if (how === 'failed')
        await postWebhook(
          app,
          'swiftpay',
          event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId }),
        );
      else await Payment.updateOne({ _id: p.id }, { $set: { status: 'expired' } });
      await postWebhook(app, 'swiftpay', capturedEvent(p));
      expect((await Refund.findOne({ paymentId: p.id }))?.reason).toBe(reason);
    }
  });
});

describe('a gateway event that dies for a known merchant', () => {
  it('opens an exception that says what died, and a person can resolve it', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 50000);
    // A refund before the capture is deferred; after the last attempt it is dead.
    const early = refundEvent(p, { refundId: 'gwr_x', reference: 'a'.repeat(24), amount: 100 });
    await postWebhook(app, 'swiftpay', early);
    await WebhookEvent.updateOne(
      { eventId: early.id },
      { $set: { attempts: 9, nextRetryAt: new Date(Date.now() - 1000) } },
    );
    await retryDueEvents();
    expect((await WebhookEvent.findOne({ eventId: early.id }))?.status).toBe('dead');
    const ex = await ReconException.findOne({ reason: 'webhook_dead', reference: early.id });
    expect(ex?.status).toBe('open');
    expect(ex?.note).toBe(
      `refund.processed not applied after 10 attempts: refund_before_capture (payment ${p.gatewayPaymentId})`,
    );
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set('Authorization', `Bearer ${m.token}`)
      .send({ note: 'compared with the gateway dashboard' });
    expect(res.status).toBe(200);
  });
});
