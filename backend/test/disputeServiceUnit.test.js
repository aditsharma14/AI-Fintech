// disputeService called directly: amount validation, deferral rules, the overcommit arithmetic, posting keys, and that every write rolls back with its transaction.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Dispute } from '../src/models/dispute.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { runTransaction } from '../src/db/transaction.js';
import { onOpened, onClosed } from '../src/services/disputeService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

let seq = 0;
const did = () => `dsp_unit_${Date.now()}_${seq++}`;

/** A captured payment of a fresh merchant, as the document the webhook handler would pass in. */
async function captured(amount = 100000) {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, amount);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const doc = /** @type {any} */ (await Payment.findById(p.id).lean());
  return { m, doc };
}
const open = (/** @type {any} */ data, /** @type {any} */ doc) =>
  runTransaction('t', (s) => onOpened(data, doc, s));
const close = (/** @type {'won' | 'lost'} */ to, /** @type {any} */ data, /** @type {any} */ doc) =>
  runTransaction('t', (s) => onClosed(to, data, doc, s));

describe('onOpened input rules', () => {
  it.each([
    ['zero', 0],
    ['negative', -5],
    ['fractional', 1.5],
    ['NaN', NaN],
    ['a numeric string', '100'],
    ['beyond the safe integers', Number.MAX_SAFE_INTEGER + 2],
    ['missing', undefined],
  ])('an amount that is %s is ignored as malformed', async (_n, amount) => {
    const { doc } = await captured();
    expect(await open({ disputeId: did(), currency: 'INR', amount }, doc)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:dispute_malformed',
    });
  });

  it('a missing dispute id is malformed too', async () => {
    const { doc } = await captured();
    expect(await open({ amount: 100 }, doc)).toMatchObject({ note: 'anomaly:dispute_malformed' });
  });

  it.each(['pending', 'created'])(
    'a %s payment defers the dispute until it is captured',
    async (status) => {
      const { doc } = await captured();
      expect(
        await open({ disputeId: did(), currency: 'INR', amount: 100 }, { ...doc, status }),
      ).toMatchObject({
        status: 'deferred',
        note: 'dispute_before_capture',
      });
    },
  );

  it('a repeat of the same dispute id is "already_applied" and books nothing more', async () => {
    const { m, doc } = await captured();
    const data = { disputeId: did(), currency: 'INR', amount: 500 };
    expect((await open(data, doc)).status).toBe('processed');
    const again = await open(data, doc);
    expect(again).toEqual({
      status: 'ignored',
      note: 'already_applied',
      merchantId: doc.merchantId,
    });
    expect(await Dispute.countDocuments({ merchantId: m.merchantId })).toBe(1);
  });
});

describe('onOpened bookkeeping', () => {
  it('flags a dispute as overcommitted exactly when refunds, pending refunds and disputes plus this one exceed the payment', async () => {
    const { doc } = await captured(1000);
    const loaded = { ...doc, refundedAmount: 100, refundPending: 50, disputedAmount: 25 };
    const over = did();
    const fits = did();
    await open({ disputeId: fits, currency: 'INR', amount: 825 }, loaded); // 175 + 825 = 1000: exactly fits
    await open({ disputeId: over, currency: 'INR', amount: 826 }, loaded); // 1001: over
    expect((await Dispute.findOne({ gatewayDisputeId: fits }).lean())?.overcommitted).toBe(false);
    expect((await Dispute.findOne({ gatewayDisputeId: over }).lean())?.overcommitted).toBe(true);
  });

  it('holds the money under a key named after the dispute, and raises the disputed amount', async () => {
    const { m, doc } = await captured();
    const id = did();
    await open({ disputeId: id, currency: 'INR', amount: 4000 }, doc);
    const dispute = await Dispute.findOne({ gatewayDisputeId: id }).lean();
    const entry = await JournalEntry.findOne({
      merchantId: m.merchantId,
      idempotencyKey: `dispute-open:${dispute?._id}`,
    }).lean();
    expect(entry?.lines.map((l) => [l.account, l.side, l.amount])).toEqual([
      ['merchant_balance', 'debit', 4000],
      ['disputes_held', 'credit', 4000],
    ]);
    expect((await Payment.findById(doc._id).lean())?.disputedAmount).toBe(4000);
  });

  it('rolls everything back when the surrounding transaction fails', async () => {
    const { doc } = await captured();
    const id = did();
    await expect(
      runTransaction('t', async (s) => {
        await onOpened({ disputeId: id, currency: 'INR', amount: 900 }, doc, s);
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');
    expect(await Dispute.countDocuments({ gatewayDisputeId: id })).toBe(0);
    expect((await Payment.findById(doc._id).lean())?.disputedAmount ?? 0).toBe(0);
  });
});

describe('onClosed', () => {
  /** An opened dispute and the payment as it stands afterwards. */
  async function opened(amount = 3000) {
    const { m, doc } = await captured();
    const id = did();
    await open({ disputeId: id, currency: 'INR', amount }, doc);
    return { m, id, amount, doc: /** @type {any} */ (await Payment.findById(doc._id).lean()) };
  }

  it.each([
    ['no dispute id', { amount: 3000 }],
    ['an unknown dispute id', { disputeId: 'nope', currency: 'INR', amount: 3000 }],
  ])('%s defers with "dispute_before_open"', async (_n, data) => {
    const { doc } = await opened();
    expect(await close('won', data, doc)).toEqual({
      status: 'deferred',
      note: 'dispute_before_open',
      merchantId: doc.merchantId,
    });
  });

  it('a dispute that belongs to a different payment also defers', async () => {
    const a = await opened();
    const b = await captured();
    expect(
      await close('won', { disputeId: a.id, currency: 'INR', amount: a.amount }, b.doc),
    ).toMatchObject({
      status: 'deferred',
      note: 'dispute_before_open',
    });
  });

  it('a different amount is an anomaly and changes nothing', async () => {
    const { id, doc } = await opened(3000);
    expect(await close('won', { disputeId: id, currency: 'INR', amount: 2999 }, doc)).toMatchObject(
      {
        status: 'ignored',
        note: 'anomaly:dispute_amount_mismatch',
      },
    );
    expect((await Dispute.findOne({ gatewayDisputeId: id }).lean())?.status).toBe('opened');
  });

  it('won releases the hold: disputed amount down, entry keyed dispute-won, money back to the merchant', async () => {
    const { m, id, amount, doc } = await opened(3000);
    expect(await close('won', { disputeId: id, currency: 'INR', amount }, doc)).toEqual({
      status: 'processed',
      merchantId: doc.merchantId,
    });
    const dispute = await Dispute.findOne({ gatewayDisputeId: id }).lean();
    expect(dispute?.status).toBe('won');
    expect((await Payment.findById(doc._id).lean())?.disputedAmount).toBe(0);
    const entry = await JournalEntry.findOne({
      merchantId: m.merchantId,
      idempotencyKey: `dispute-won:${dispute?._id}`,
    }).lean();
    expect(entry?.lines.map((l) => [l.account, l.side])).toEqual([
      ['disputes_held', 'debit'],
      ['merchant_balance', 'credit'],
    ]);
  });

  it('lost gives the hold away: disputed amount stays, entry keyed dispute-lost, credited to gateway_receivable', async () => {
    const { m, id, amount, doc } = await opened(3000);
    await close('lost', { disputeId: id, currency: 'INR', amount }, doc);
    const dispute = await Dispute.findOne({ gatewayDisputeId: id }).lean();
    expect(dispute?.status).toBe('lost');
    expect((await Payment.findById(doc._id).lean())?.disputedAmount).toBe(3000);
    const entry = await JournalEntry.findOne({
      merchantId: m.merchantId,
      idempotencyKey: `dispute-lost:${dispute?._id}`,
    }).lean();
    expect(entry?.lines.map((l) => [l.account, l.side])).toEqual([
      ['disputes_held', 'debit'],
      ['gateway_receivable', 'credit'],
    ]);
  });

  it('a second close is "already_applied" when it repeats the first and an anomaly when it contradicts it', async () => {
    const { id, amount, doc } = await opened(3000);
    await close('won', { disputeId: id, currency: 'INR', amount }, doc);
    expect(await close('won', { disputeId: id, currency: 'INR', amount }, doc)).toMatchObject({
      status: 'ignored',
      note: 'already_applied',
    });
    expect(await close('lost', { disputeId: id, currency: 'INR', amount }, doc)).toMatchObject({
      status: 'ignored',
      note: 'anomaly:dispute_closed',
    });
  });

  it('rolls the close back with a failing transaction (status, payment and postings)', async () => {
    const { m, id, amount, doc } = await opened(3000);
    await expect(
      runTransaction('t', async (s) => {
        await onClosed('won', { disputeId: id, currency: 'INR', amount }, doc, s);
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');
    expect((await Dispute.findOne({ gatewayDisputeId: id }).lean())?.status).toBe('opened');
    expect((await Payment.findById(doc._id).lean())?.disputedAmount).toBe(3000);
    expect(
      await JournalEntry.countDocuments({
        merchantId: m.merchantId,
        idempotencyKey: /^dispute-won:/,
      }),
    ).toBe(0);
  });
});
