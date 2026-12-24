// Every payment, refund and dispute state against every gateway event: each cell is delivered for real and must end as the table says; a new state or event with no row fails (audit round 4, item 3).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { CELLS } from './helpers/eventMatrix.js';
import { HANDLED_EVENTS } from '../src/services/webhookService.js';
import { TRANSITIONS } from '../src/services/paymentStateMachine.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { Dispute } from '../src/models/dispute.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

const AMOUNT = 50000;
const gp = (/** @type {{ gatewayPaymentId: string }} */ p) => ({
  gatewayPaymentId: p.gatewayPaymentId,
});

/** A payment in the given status, on a fresh merchant. @param {string} status */
async function paymentIn(status) {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, AMOUNT);
  const set = (/** @type {Record<string, unknown>} */ s) =>
    Payment.updateOne({ _id: p.id }, { $set: s });
  if (['captured', 'partially_refunded', 'refunded'].includes(status))
    await postWebhook(app, 'swiftpay', capturedEvent(p));
  if (status === 'partially_refunded') await set({ status, refundedAmount: 10000 });
  if (status === 'refunded') await set({ status, refundedAmount: AMOUNT });
  if (status === 'created' || status === 'expired') await set({ status });
  if (status === 'failed') await postWebhook(app, 'swiftpay', event('payment.failed', gp(p)));
  return { m, auth, p };
}
/** A refund of 20000 in the given state on a captured payment. @param {string} state */
async function refundIn(state) {
  const c = await paymentIn('captured');
  gateway.setRefundMode(
    state === 'failed' ? 'reject' : state === 'unknown' ? 'timeout_before_processing' : 'ok',
  );
  const res = await request(app)
    .post(`/api/v1/payments/${c.p.id}/refunds`)
    .set(c.auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount: 20000 });
  gateway.setRefundMode('ok');
  const refundId = String((await Refund.findOne({ paymentId: c.p.id }))?._id ?? res.body.data?.id);
  const refundEvent = (/** @type {string} */ gwId = `gwr_${refundId}`, amount = 20000) =>
    event('refund.processed', {
      ...gp(c.p),
      refundId: gwId,
      reference: refundId,
      amount,
      currency: 'INR',
    });
  if (state === 'processed') await postWebhook(app, 'swiftpay', refundEvent());
  return { ...c, refundId, refundEvent };
}
/** @param {{ p: { gatewayPaymentId: string } }} c @param {string} type */
const disputeEvent = (c, type) =>
  event(type, {
    ...gp(c.p),
    disputeId: `dp_${c.p.gatewayPaymentId}`,
    amount: 40000,
    currency: 'INR',
  });

/** @param {string} state @param {string} ev */
async function buildPayment(state, ev) {
  const c = await paymentIn(state);
  if (ev === 'payment.captured') return { ...c, ev: capturedEvent(c.p) };
  if (ev === 'payment.failed') return { ...c, ev: event('payment.failed', gp(c.p)) };
  if (ev === 'dispute.opened' || ev === 'dispute.won' || ev === 'dispute.lost')
    return { ...c, ev: disputeEvent(c, ev) };
  const unknown = {
    ...gp(c.p),
    refundId: 'gwr_x',
    reference: String(new mongoose.Types.ObjectId()),
    amount: 20000,
    currency: 'INR',
  };
  return { ...c, ev: event(ev, unknown) };
}
/** @param {string} state @param {string} variant */
async function buildRefund(state, variant) {
  const c = await refundIn(state);
  if (variant.includes('same id')) return { ...c, ev: c.refundEvent() };
  if (variant.includes('other id')) return { ...c, ev: c.refundEvent('gwr_a_different_one') };
  return { ...c, ev: c.refundEvent(undefined, 5) };
}
/** @param {string} state @param {string} ev */
async function buildDispute(state, ev) {
  const c = await paymentIn('captured');
  const steps = { none: [], opened: ['opened'], won: ['opened', 'won'], lost: ['opened', 'lost'] };
  for (const step of steps[/** @type {keyof typeof steps} */ (state)])
    await postWebhook(app, 'swiftpay', disputeEvent(c, `dispute.${step}`));
  return { ...c, ev: disputeEvent(c, ev) };
}

/** Builds the state, returns the event to deliver. @param {string} key @returns {Promise<{ m: { merchantId: string }, p: { id: string }, ev: object }>} */
function build(key) {
  const [subject, rest] = key.split(' x ');
  const [kind, state] = subject.split(':');
  if (kind === 'payment') return buildPayment(state, rest);
  if (kind === 'refund') return buildRefund(state, rest);
  return buildDispute(state, rest);
}

const counts = async (/** @type {string} */ merchantId, /** @type {string} */ paymentId) => ({
  journal: await JournalEntry.countDocuments({ merchantId }),
  exceptions: await ReconException.countDocuments({ merchantId, status: 'open' }),
  refunds: await Refund.countDocuments({ paymentId }),
});

/** @typedef {{ journal: number, exceptions: number, refunds: number }} Counts */
/** @typedef {{ booked: boolean, opened: boolean, grew: boolean, info: string, note?: string | null, status?: string, paymentStatus?: string }} Seen */

/** What each result class means, as checks on what was seen. */
const CHECKS = /** @type {Record<string, (s: Seen) => void>} */ ({
  books: (s) => expect(s.booked, s.info).toBe(true),
  books_refund: (s) => expect(s.booked && s.grew, s.info).toBe(true),
  exception: (s) => expect([s.opened, s.booked], s.info).toEqual([true, false]),
  already: (s) => {
    expect([s.booked, s.opened, s.grew], s.info).toEqual([false, false, false]);
    expect(s.note, s.info).toBe('already_applied');
  },
  deferred: (s) =>
    expect([s.status, s.booked, s.opened], s.info).toEqual(['deferred', false, false]),
  to_failed: (s) => expect([s.paymentStatus, s.booked], s.info).toEqual(['failed', false]),
  no_money: (s) =>
    expect([s.booked, s.opened, s.status], s.info).toEqual([false, false, 'ignored']),
});

/** Delivers the cell's event and checks what the cell says happened. @param {import('./helpers/eventMatrix.js').Cell} c */
async function runCell(c) {
  const ctx = await build(c.key);
  const before = await counts(ctx.m.merchantId, ctx.p.id);
  const ev = /** @type {{ id: string }} */ (ctx.ev);
  expect((await postWebhook(app, 'swiftpay', ev)).status).toBe(200);
  const after = await counts(ctx.m.merchantId, ctx.p.id);
  const stored = await WebhookEvent.findOne({ eventId: ev.id }).lean();
  CHECKS[c.expect]({
    booked: after.journal > before.journal,
    opened: after.exceptions > before.exceptions,
    grew: after.refunds > before.refunds,
    info: `${c.key}: ${stored?.status} ${stored?.note}`,
    note: stored?.note,
    status: stored?.status,
    paymentStatus: (await Payment.findById(ctx.p.id))?.status,
  });
}

describe('every state against every gateway event', () => {
  for (const c of CELLS) it(`${c.key} -> ${c.expect}`, () => runCell(c));
});

describe('the table has a row for everything that exists', () => {
  const have = new Set(CELLS.map((c) => c.key));
  const refundStates = /** @type {string[]} */ (Refund.schema.path('status').options.enum);
  const disputeStates = /** @type {string[]} */ (Dispute.schema.path('status').options.enum);
  const required = [
    ...Object.keys(TRANSITIONS).flatMap((s) => HANDLED_EVENTS.map((e) => `payment:${s} x ${e}`)),
    ...refundStates.flatMap((s) =>
      ['same id', 'other id', 'wrong amount'].map((v) => `refund:${s} x refund.processed (${v})`),
    ),
    ...['none', ...disputeStates].flatMap((s) =>
      HANDLED_EVENTS.filter((e) => e.startsWith('dispute.')).map((e) => `dispute:${s} x ${e}`),
    ),
  ];

  it('has a cell for every payment status x event, refund status x variant and dispute status x event', () => {
    expect(required.filter((k) => !have.has(k))).toEqual([]);
    expect([...have].filter((k) => !required.includes(k))).toEqual([]);
  });

  it('is written out in docs/gateway-event-matrix.md, row for row', () => {
    const file = new URL('../../docs/gateway-event-matrix.md', import.meta.url);
    expect(existsSync(file)).toBe(true);
    const doc = readFileSync(file, 'utf8');
    for (const c of CELLS) {
      const row = doc.split('\n').find((l) => l.startsWith(`| \`${c.key}\``));
      expect(row, `no row for ${c.key}`).toBeTruthy();
      expect(row).toContain(c.booked);
      expect(row).toContain(c.sees);
      expect(row).toContain(c.expect);
    }
  });
});
