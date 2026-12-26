// Seeded random histories of refunds against an independent record of the gateway: whatever the gateway moved and told us about must be booked at its own figures or have a review open.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { ReconException } from '../src/models/reconException.js';
import { getBalances } from '../src/services/ledgerService.js';
import { fitsRefund } from '../src/lib/money.js';
import { reportsOf, sameFigures } from '../src/lib/reviewReports.js';
import { resolveRefunds } from '../src/workers/refundResolver.js';

/** The reviews that stop refunds on their payment while open. */
/** @type {Array<'refund_mismatch' | 'refund_after_release' | 'refund_unknown' | 'refund_repeated'>} */
const BLOCKS = ['refund_mismatch', 'refund_after_release', 'refund_unknown', 'refund_repeated'];

/** To replay a failure: HISTORY_SEED=<seed printed> HISTORIES=1 npx vitest run test/randomHistories.test.js */
const BASE_SEED = Number(process.env.HISTORY_SEED ?? 20261224);
const HISTORIES = Number(process.env.HISTORIES ?? 30);

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);

/** A small seeded generator (mulberry32): the same seed gives the same history. @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What the gateway really did, kept apart from our database: a refund it made, with its own id, amount and currency.
 * `told` is set once the app was told (an event, or its own request that the gateway answered); `decided` once a person recorded it as handled elsewhere.
 * @typedef {{ id: string, amount: number, currency: string, ours: string | null, told: boolean, decided: boolean }} Made
 */

/** @param {any[]} refunds @param {string[]} states */
const sumOf = (refunds, states) =>
  refunds.filter((r) => states.includes(r.status) && !r.orphan).reduce((n, r) => n + r.amount, 0);

class History {
  /** @param {number} seed */
  constructor(seed) {
    this.seed = seed;
    this.next = rng(seed);
    /** @type {string[]} */
    this.trace = [`seed=${seed}`];
    this.n = 0;
    this.worth = [50000, 80000, 120000][this.pick(3)];
    /** @type {any} */
    this.m = null;
    /** The merchant's payments, each with the refunds the gateway really made on it. @type {Array<{ p: any, made: Made[] }>} */
    this.pays = [];
    this.idx = 0;
    /** The dispute a capacity step opened. */
    this.disputeId = '';
    this.disputeAmount = 0;
    /** Rules broken while the history ran (an answer the system should have refused, accepted). @type {string[]} */
    this.broken = [];
  }
  get p() {
    return this.pays[this.idx].p;
  }
  get made() {
    return this.pays[this.idx].made;
  }
  get amount() {
    return this.p.amount;
  }
  /** @param {number} n */
  pick(n) {
    return Math.floor(this.next() * n);
  }
  /** @param {number} p */
  chance(p) {
    return this.next() < p;
  }
  /** @param {string} s */
  say(s) {
    this.trace.push(s);
  }
  get auth() {
    return { Authorization: `Bearer ${this.m.token}` };
  }

  /** @param {string} type */
  hook(type) {
    const data = { gatewayPaymentId: this.p.gatewayPaymentId, reference: this.p.id };
    return postWebhook(app, 'swiftpay', event(type, data));
  }

  /** The payment is captured, sometimes failed first, sometimes captured twice. */
  async capture() {
    this.m = await registerMerchant(app);
    for (const worth of [this.worth, this.worth + 10000]) {
      const p = await pendingPayment(app, this.m.token, worth);
      this.pays.push({ p, made: [] });
      this.idx = this.pays.length - 1;
      await this.capturePayment();
    }
    this.idx = 0;
  }

  async capturePayment() {
    if (this.chance(0.15)) {
      this.say('event payment.failed');
      await this.hook('payment.failed');
    }
    this.say('event payment.captured');
    await postWebhook(app, 'swiftpay', capturedEvent(this.p));
    if (this.chance(0.3))
      await postWebhook(app, 'swiftpay', capturedEvent(this.p, `evt_${randomUUID()}`));
  }

  /** Refunds our own system asked the gateway for and the gateway really made: read from the gateway's own record. */
  async syncOurs() {
    for (const { p, made } of this.pays)
      for (const r of await Refund.find({ paymentId: p.id })) {
        const g = gateway.refunds.get(String(r._id));
        if (g && !made.some((x) => x.ours === String(r._id)))
          made.push({
            id: g.refundId,
            amount: g.amount,
            currency: g.currency ?? 'INR',
            ours: String(r._id),
            told: false,
            decided: false,
          });
      }
  }

  /** @param {Made} g @param {string | null} reference */
  async deliver(g, reference) {
    g.told = true;
    this.say(`event refund.processed ${g.id} ${g.amount} ${g.currency} ref=${reference ?? '?'}`);
    const ev = event('refund.processed', {
      gatewayPaymentId: this.p.gatewayPaymentId,
      refundId: g.id,
      reference: reference ?? `rf_${randomUUID()}`,
      amount: g.amount,
      currency: g.currency,
    });
    await postWebhook(app, 'swiftpay', ev);
    if (this.chance(0.3)) await postWebhook(app, 'swiftpay', ev); // the same event again
    if (this.chance(0.3)) await postWebhook(app, 'swiftpay', { ...ev, id: `evt_${randomUUID()}` });
  }

  /** @param {string} id @param {number} amount @param {string} currency @returns {Made} */
  makeAtGateway(id, amount, currency) {
    const g = { id, amount, currency, ours: null, told: false, decided: false };
    this.made.push(g);
    return g;
  }

  /** We ask for a refund, with the gateway answering, rejecting or going quiet; sometimes it really makes it at other figures. */
  async askRefund() {
    const modes = /** @type {const} */ ([
      'ok',
      'ok',
      'ok',
      'reject',
      'timeout_before_processing',
      'timeout_after_processing',
    ]);
    const mode = modes[this.pick(modes.length)];
    const ask = [5000, 12000, 20000, 30000, 40000, this.amount][this.pick(6)];
    this.say(`we ask a refund of ${ask} (${mode})`);
    gateway.setRefundMode(mode);
    const blocker = await this.blockerOn(this.p.id);
    const res = await request(app)
      .post(`/api/v1/payments/${this.p.id}/refunds`)
      .set(this.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ amount: ask });
    if (blocker && res.status < 300)
      this.broken.push(
        `a refund of ${ask} was accepted while ${blocker.reason} ${blocker.reference} was open`,
      );
    gateway.setRefundMode('ok');
    if (mode === 'timeout_before_processing' && this.chance(0.5)) await this.gatewayActsLater();
    await this.syncOurs();
  }

  /**
   * An open review that must stop refunds on this payment, found the way a person would: it names the payment, or (a refund mismatch) the
   * refund of ours it is about, whatever the review itself says.
   * @param {string} paymentId @returns {Promise<InstanceType<typeof ReconException> | null>}
   */
  async blockerOn(paymentId) {
    const open = await ReconException.find({
      merchantId: this.m.merchantId,
      status: 'open',
      reason: { $in: BLOCKS },
    });
    for (const e of open) {
      if (String(e.paymentId) === paymentId) return e;
      const own = e.reason === 'refund_mismatch' ? await Refund.findById(e.reference) : null;
      if (own && String(own.paymentId) === paymentId) return e;
    }
    return null;
  }

  /** The gateway made a refund we never got an answer for, at the amount asked or at another one, in rupees or not. */
  async gatewayActsLater() {
    const open = await Refund.findOne({
      paymentId: this.p.id,
      status: { $in: ['pending', 'unknown'] },
    }).sort({ _id: -1 });
    if (!open || gateway.refunds.has(String(open._id))) return;
    const other = this.chance(0.5)
      ? Math.max(1, open.amount - 1 - this.pick(open.amount - 1))
      : open.amount;
    const currency = this.chance(0.25) ? 'USD' : 'INR';
    this.say(`the gateway really refunds ${other} ${currency} for ${open._id}`);
    gateway.refunds.set(String(open._id), { refundId: `gwr_${open._id}`, amount: other, currency });
  }

  /** The gateway tells us about one of its refunds we have not been told of. */
  async tellOne() {
    const untold = this.made.filter((x) => !x.told);
    if (!untold.length) return;
    const g = untold[this.pick(untold.length)];
    await this.deliver(g, g.ours);
  }

  /** A refund made outside the app (the gateway dashboard), reported under an unknown reference or one of ours. */
  async outside() {
    const amount = [1000, 5000, 15000, 40000][this.pick(4)];
    const g = this.makeAtGateway(
      `gwx_${this.seed}_${(this.n += 1)}`,
      amount,
      this.chance(0.2) ? 'USD' : 'INR',
    );
    this.say(`the gateway makes ${g.id} ${g.amount} ${g.currency} outside the app`);
    const done = await Refund.find({
      paymentId: this.p.id,
      status: { $in: ['processed', 'failed'] },
    });
    const named = this.chance(0.5) && done.length ? done[this.pick(done.length)] : null;
    await this.deliver(g, named ? String(named._id) : null);
  }

  /** The gateway reports a refund of OURS (its id is the one our own request produced) under a reference we do not know. */
  async ourIdUnknownRef() {
    const ours = this.made.filter((x) => x.ours);
    if (!ours.length) return;
    const g = ours[this.pick(ours.length)];
    this.say(`the gateway reports ${g.id}, one of our own, under an unknown reference`);
    await this.deliver(g, null);
  }

  /** The gateway's report of a refund made on the other payment arrives with this payment's gateway id (a misattributed event). */
  async collide() {
    const other = this.pays[1 - this.idx].made;
    if (!other.length) return;
    const g = other[this.pick(other.length)];
    this.say(`the gateway's ${g.id} (made on the other payment) is reported on this one`);
    await this.deliver({ ...g, ours: null }, null);
  }

  /** A cardholder dispute opens on the payment, and sometimes closes. */
  async dispute() {
    const id = `dp_${this.seed}_${(this.n += 1)}`;
    const amount = [1000, 8000, 20000, 40000][this.pick(4)];
    const send = (/** @type {string} */ type) =>
      postWebhook(
        app,
        'swiftpay',
        event(type, {
          gatewayPaymentId: this.p.gatewayPaymentId,
          disputeId: id,
          amount,
          currency: 'INR',
        }),
      );
    this.say(`dispute ${id} of ${amount} opens`);
    await send('dispute.opened');
    if (this.chance(0.5)) {
      const closing = this.chance(0.5) ? 'dispute.won' : 'dispute.lost';
      this.say(`dispute ${id} ${closing}`);
      await send(closing);
    }
  }

  /** A person decides, and the resolver runs straight after (or the other way round). */
  async decideThenSweep() {
    if (this.chance(0.5)) {
      await this.human();
      await this.resolver();
    } else {
      await this.resolver();
      await this.human();
    }
  }

  /** A refund of ours the gateway had rejected (or we released) that it confirms after all, at our amount or another. */
  async confirmReleased() {
    const failed = await Refund.find({ paymentId: this.p.id, status: 'failed' });
    if (!failed.length) return;
    const r = failed[this.pick(failed.length)];
    const less = Math.max(1, r.amount - 1 - this.pick(r.amount - 1 || 1));
    const g = this.makeAtGateway(
      `gwl_${r._id}_${this.made.length}`,
      this.chance(0.5) ? r.amount : less,
      this.chance(0.2) ? 'USD' : 'INR',
    );
    this.say(`the gateway confirms ${g.id} ${g.amount} ${g.currency} for released ${r._id}`);
    await this.deliver(g, String(r._id));
  }

  async resolver() {
    this.say('the resolver runs');
    await resolveRefunds({ gatewayClient: gateway, staleAfterMs: -1, limit: 50 });
    await this.syncOurs();
  }

  /**
   * What a person who tells the truth tries, in order, for an exception: the gateway's own record decides.
   * @param {InstanceType<typeof ReconException>} ex @returns {string[]}
   */
  triesFor(ex) {
    const g = this.made.find((x) => x.id === ex.gatewayRef);
    // The gateway's refund was made on the other payment: this report is misattributed, and the truth is "recorded elsewhere".
    if (!g && this.pays.some((x) => x.made.some((y) => y.id === ex.gatewayRef)))
      return ['recorded_elsewhere'];
    if (ex.reason === 'refund_after_release') return ['book_refund', 'recorded_elsewhere'];
    if (ex.reason === 'refund_unknown' || ex.reason === 'refund_repeated')
      return g ? ['book_external_refund', 'recorded_elsewhere'] : [];
    return ex.reason === 'refund_mismatch' ? this.mismatchTries(ex, g) : [];
  }

  /** @param {InstanceType<typeof ReconException>} ex @param {Made | undefined} g @returns {string[]} */
  mismatchTries(ex, g) {
    const ours = g ?? this.made.find((x) => x.ours === ex.reference);
    if (!ours) return ['release'];
    const asked = ours.amount === ex.expected && ours.currency === 'INR';
    return asked ? ['settle'] : ['book_gateway_amount'];
  }

  /**
   * The figures a person who knows what the gateway really made chooses to book, among the reports they read.
   * @param {InstanceType<typeof ReconException>} ex @param {string} outcome
   */
  figuresFor(ex, outcome) {
    if (!outcome.startsWith('book')) return {};
    const g = this.made.find((x) => x.id === ex.gatewayRef);
    const reports = reportsOf(ex);
    const hit =
      g && reports.find((r) => sameFigures(r, { amount: g.amount, currency: g.currency }));
    const chosen = hit ?? reports[reports.length - 1];
    const amount = chosen?.amount;
    return typeof amount === 'number' ? { figures: { amount, currency: chosen.currency } } : {};
  }

  /** @param {InstanceType<typeof ReconException>} ex @param {string} outcome @param {number} [seen] @returns {Promise<number>} the status */
  async resolveWith(ex, outcome, seen = reportsOf(ex).length) {
    this.say(
      `a person resolves ${ex.reason} ${ex.reference} with ${outcome} (saw ${seen} reports)`,
    );
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex._id}/resolve`)
      .set(this.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ note: `seed ${this.seed}`, outcome, seen, ...this.figuresFor(ex, outcome) });
    this.say(`  -> ${res.status} ${res.body?.error?.code ?? ''}`);
    if (res.status === 200 && outcome === 'recorded_elsewhere') await this.noteDismissed(ex);
    return res.status;
  }

  /** @param {InstanceType<typeof ReconException>} ex */
  async noteDismissed(ex) {
    for (const g of this.made) if (g.id === ex.gatewayRef) g.decided = true;
    // An answer that the system takes and at once has to reopen was one it should have refused.
    if ((await ReconException.findById(ex._id))?.status === 'open')
      this.broken.push(
        `recorded_elsewhere on ${ex.reason} ${ex.reference} was accepted, though it fitted the payment`,
      );
  }

  /** A person goes through what is open and records what the gateway really did (or leaves it open when the books refuse it). */
  async human() {
    for (const ex of await ReconException.find({ merchantId: this.m.merchantId, status: 'open' })) {
      const at = this.pays.findIndex(
        (x) => String(x.p.id) === String(ex.paymentId ?? ex.reference),
      );
      if (at >= 0) this.idx = at;
      // Sometimes a person reaches for "recorded elsewhere" first, whether or not the books could take the refund: the system must judge.
      const eager = this.chance(0.25) ? ['recorded_elsewhere'] : [];
      for (const outcome of [...eager, ...this.triesFor(ex)])
        if ((await this.resolveWith(ex, outcome)) === 200) break;
    }
  }

  /**
   * A person closes a review of a refund the gateway really made as "not refunded" by mistake, and the gateway reports it again (a new event id):
   * a report that contradicts the answer must open a review again.
   */
  async wrongClick() {
    const open = await ReconException.find({
      merchantId: this.m.merchantId,
      status: 'open',
      reason: { $in: ['refund_unknown', 'refund_repeated', 'refund_after_release'] },
    });
    const ex = open.find((e) => this.made.some((g) => g.id === e.gatewayRef));
    const g = this.made.find((x) => x.id === ex?.gatewayRef);
    if (!ex || !g) return;
    if ((await this.resolveWith(ex, 'not_refunded')) !== 200) return;
    this.say(`the gateway reports ${g.id} again after the mistaken answer`);
    await this.deliver(g, ex.reference.split(':')[0]);
  }

  /** A review is open for a refund nobody booked; the gateway reports the same refund again at other figures (another amount, or another currency). */
  async changedFigures() {
    const ex = await this.openUnbooked();
    const g = this.made.find((x) => x.id === ex?.gatewayRef && !x.ours);
    if (!ex || !g) return;
    g.amount = this.chance(0.5)
      ? Math.max(1, g.amount - 1 - this.pick(Math.max(1, g.amount - 1)))
      : g.amount;
    g.currency = this.chance(0.3) ? (g.currency === 'INR' ? 'USD' : 'INR') : g.currency;
    this.say(
      `the gateway reports ${g.id} again at ${g.amount} ${g.currency} while its review is open`,
    );
    await this.deliver(g, ex.reference.split(':')[0]);
  }

  /** A person who loaded the review before a new report arrived answers it: the system must refuse (409), whatever they answer. */
  async staleAnswer() {
    const ex = await this.openUnbooked();
    if (!ex) return;
    const seen = reportsOf(ex).length;
    await this.changedFigures();
    const now = await ReconException.findById(ex._id);
    if (!now || now.status !== 'open' || reportsOf(now).length === seen) return;
    const outcome = this.chance(0.5) ? 'recorded_elsewhere' : 'not_refunded';
    if ((await this.resolveWith(now, outcome, seen)) === 200)
      this.broken.push(
        `an answer from a page that missed a report was accepted: ${ex.reason} ${ex.reference}`,
      );
  }

  /**
   * An open review about a refund of the gateway's that no booking carries.
   * @returns {Promise<InstanceType<typeof ReconException> | null>}
   */
  async openUnbooked() {
    const open = await ReconException.find({
      merchantId: this.m.merchantId,
      status: 'open',
      reason: { $in: BLOCKS },
    });
    const done = await Refund.find({ merchantId: this.m.merchantId, status: 'processed' });
    const free = open.filter(
      (e) => e.gatewayRef && !done.some((r) => r.gatewayRefundId === e.gatewayRef),
    );
    return free.length ? free[this.pick(free.length)] : null;
  }

  /**
   * Capacity is held (a refund of ours that went quiet, a dispute, or a refund the gateway made at another amount), a refund the gateway made
   * outside cannot be booked and a person answers "recorded elsewhere"; then the capacity comes back some way.
   */
  async capacityDance() {
    const left = await this.refundableNow();
    if (left < 4000) return;
    const held = Math.min(left, [5000, 20000, left, left][this.pick(4)]);
    const how = [0, 1, 2, 2][this.pick(4)]; // 0: our refund went quiet, 1: a dispute, 2: the gateway made our refund at another amount
    const hold = await this.holdCapacity(how, held);
    if (!hold) return;
    const { ours, back } = hold;
    const g = this.makeAtGateway(
      `gwo_${this.seed}_${(this.n += 1)}`,
      left - held + 1 + this.pick(Math.max(1, back)),
      'INR',
    );
    this.say(
      `capacity: ${held} is held (way ${how}); the gateway makes ${g.id} ${g.amount} outside, which cannot be booked yet`,
    );
    await this.deliver(g, null);
    await this.answerWith('recorded_elsewhere', (e) => e.gatewayRef === g.id);
    if (how === 2 && ours && this.chance(0.8))
      await this.answerWith('recorded_elsewhere', (e) => e.reference === ours);
    await this.capacityReturns(how, ours);
  }

  /** What the payment can still take, by its own record (0 when it cannot take refunds at all). */
  async refundableNow() {
    const pay = await Payment.findById(this.p.id);
    if (!pay || !['captured', 'partially_refunded'].includes(pay.status)) return 0;
    return (
      pay.amount - (pay.refundedAmount ?? 0) - (pay.refundPending ?? 0) - (pay.disputedAmount ?? 0)
    );
  }

  /**
   * @param {number} how @param {number} held
   * @returns {Promise<{ ours: string | null, back: number } | null>} what holds the capacity, and how much comes back when it ends
   */
  async holdCapacity(how, held) {
    if (how === 1) {
      await this.openDispute(held);
      return { ours: null, back: held };
    }
    const ours = await this.quietRefund(held);
    if (!ours) return null;
    return { ours, back: how === 2 ? held - (await this.madeAtAnother(ours, held)) : held };
  }

  /** @param {number} amount */
  async openDispute(amount) {
    this.say(`dispute of ${amount} opens`);
    this.disputeId = `dp_${this.seed}_${(this.n += 1)}`;
    this.disputeAmount = amount;
    await this.disputeEvent('dispute.opened', amount);
  }

  /** @param {string} type @param {number} amount */
  disputeEvent(type, amount) {
    return postWebhook(
      app,
      'swiftpay',
      event(type, {
        gatewayPaymentId: this.p.gatewayPaymentId,
        disputeId: this.disputeId,
        amount,
        currency: 'INR',
      }),
    );
  }

  /** A refund of ours the gateway has not answered: it holds its capacity. @param {number} amount @returns {Promise<string | null>} its id */
  async quietRefund(amount) {
    this.say(`we ask a refund of ${amount} and the gateway goes quiet`);
    gateway.setRefundMode('timeout_before_processing');
    await request(app)
      .post(`/api/v1/payments/${this.p.id}/refunds`)
      .set(this.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ amount });
    gateway.setRefundMode('ok');
    const open = await Refund.findOne({ paymentId: this.p.id, status: 'unknown', amount }).sort({
      _id: -1,
    });
    return open ? String(open._id) : null;
  }

  /** The gateway made our refund at a smaller amount, and says so. @param {string} id @param {number} asked @returns {Promise<number>} the amount */
  async madeAtAnother(id, asked) {
    const made = Math.max(1, asked - 1 - this.pick(Math.max(1, asked - 1)));
    gateway.refunds.set(id, { refundId: `gwr_${id}`, amount: made, currency: 'INR' });
    await this.syncOurs();
    const g = this.made.find((x) => x.ours === id);
    if (g) await this.deliver(g, id);
    return made;
  }

  /** @param {string} outcome @param {(e: InstanceType<typeof ReconException>) => boolean} which */
  async answerWith(outcome, which) {
    const open = await ReconException.find({ merchantId: this.m.merchantId, status: 'open' });
    const ex = open.find(which);
    if (ex) await this.resolveWith(ex, outcome);
  }

  /** @param {number} how @param {string | null} ours */
  async capacityReturns(how, ours) {
    if (how === 1) {
      this.say('the dispute is won');
      await this.disputeEvent('dispute.won', this.disputeAmount);
    } else if (how === 0) {
      this.say('the gateway now rejects our quiet refund');
      gateway.setRefundMode('reject');
      await this.resolver();
      gateway.setRefundMode('ok');
    } else {
      // The gateway really made it, so the truth is to book what it made.
      await this.answerWith('book_gateway_amount', (e) => e.reference === ours);
    }
  }

  /** A payment the gateway failed, a refund it made on it that we cannot book (answered or not), then a late capture: no automatic refund may be reserved. */
  async lateAfterOutside() {
    const p = await pendingPayment(app, this.m.token, 50000);
    this.say('a payment fails, the gateway refunds 20000 outside, then a late capture arrives');
    await postWebhook(
      app,
      'swiftpay',
      event('payment.failed', { gatewayPaymentId: p.gatewayPaymentId }),
    );
    const refundId = `gwr_late_${this.seed}_${(this.n += 1)}`;
    await postWebhook(
      app,
      'swiftpay',
      event('refund.processed', {
        gatewayPaymentId: p.gatewayPaymentId,
        refundId,
        reference: 'not_ours',
        amount: 20000,
        currency: 'INR',
      }),
    );
    if (this.chance(0.5))
      await this.answerWith('recorded_elsewhere', (e) => e.gatewayRef === refundId);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    if (await Refund.exists({ paymentId: p.id, orphan: true }))
      this.broken.push(
        `an automatic refund was reserved on ${p.id}, which already had a gateway refund of 20000`,
      );
  }

  async noise() {
    this.say('event payment.failed (noise)');
    await this.hook('payment.failed');
  }

  async randomStep() {
    const ops = /** @type {Array<[number, () => Promise<void>]>} */ ([
      [4, () => this.askRefund()],
      [3, () => this.tellOne()],
      [2, () => this.outside()],
      [2, () => this.confirmReleased()],
      [3, () => this.resolver()],
      [3, () => this.human()],
      [1, () => this.noise()],
      [2, () => this.changedFigures()],
      [4, () => this.capacityDance()],
      [1, () => this.lateAfterOutside()],
      [1, () => this.staleAnswer()],
      [2, () => this.wrongClick()],
      [2, () => this.ourIdUnknownRef()],
      [1, () => this.collide()],
      [1, () => this.dispute()],
      [3, () => this.decideThenSweep()],
      [1, async () => void (this.idx = this.pick(this.pays.length))],
    ]);
    let w = this.next() * ops.reduce((n, [weight]) => n + weight, 0);
    for (const [weight, run] of ops) {
      w -= weight;
      if (w < 0) return run();
    }
  }

  /** Lets the system catch up (resolver passes) and a person go through what is open, then marks what the app learned for itself. */
  async settleDown() {
    for (let i = 0; i < 2; i += 1) {
      await this.resolver();
      await this.human();
    }
    for (const g of this.pays.flatMap((x) => x.made)) {
      const r = g.ours ? await Refund.findById(g.ours) : null;
      if (r && r.status !== 'failed') g.told = true; // the system asked the gateway, and learned its answer
    }
    await this.human();
  }

  /** The books against the gateway's record. @returns {Promise<string[]>} what differs, empty when it agrees */
  async compare() {
    const exs = await ReconException.find({ merchantId: this.m.merchantId });
    const books = await getBalances(this.m.merchantId);
    const all = await Refund.find({ merchantId: this.m.merchantId });
    const waiting = all
      .filter((r) => ['pending', 'unknown'].includes(r.status))
      .reduce((n, r) => n + r.amount, 0);
    const payable = books.accounts.find((a) => a.account === 'refunds_payable')?.balance ?? 0;
    /** @type {string[]} */
    const out = [];
    if (!books.balanced) out.push('the ledger does not balance');
    if (payable !== waiting) out.push(`refunds_payable ${payable} != refunds waiting ${waiting}`);
    for (this.idx = 0; this.idx < this.pays.length; this.idx += 1) {
      const pay = await Payment.findById(this.p.id);
      const refunds = all.filter((r) => String(r.paymentId) === String(this.p.id));
      const mine = exs.filter((e) => !e.paymentId || String(e.paymentId) === String(this.p.id));
      const found = [
        ...this.sumsProblems(pay, refunds),
        ...this.bookedProblems(refunds),
        ...this.toldProblems(pay, refunds, mine),
        ...this.chargedProblems(pay, refunds),
      ];
      out.push(...found.map((f) => `payment ${this.idx}: ${f}`));
    }
    return [...new Set([...out, ...this.broken, ...(await this.blockedProblems())])];
  }

  /** While a review that blocks refunds is open on a payment, a refund request on it must be refused. */
  async blockedProblems() {
    /** @type {string[]} */
    const out = [];
    for (const [i, { p }] of this.pays.entries()) {
      const open = await this.blockerOn(p.id);
      if (!open) continue;
      const res = await request(app)
        .post(`/api/v1/payments/${p.id}/refunds`)
        .set(this.auth)
        .set('Idempotency-Key', randomUUID())
        .send({ amount: 1 });
      if (res.status < 300)
        out.push(
          `payment ${i}: a refund was accepted while ${open.reason} ${open.reference} is open`,
        );
    }
    return out;
  }

  /** @param {any} pay @param {any[]} refunds */
  sumsProblems(pay, refunds) {
    const refunded = Number(pay?.refundedAmount);
    const reserved = Number(pay?.refundPending);
    const waiting = sumOf(refunds, ['pending', 'unknown']);
    const checks = /** @type {Array<[boolean, string]>} */ ([
      [
        refunded !== sumOf(refunds, ['processed']),
        `refundedAmount ${refunded} != booked refunds ${sumOf(refunds, ['processed'])}`,
      ],
      [reserved !== waiting, `refundPending ${reserved} != refunds waiting ${waiting}`],
      [refunded + reserved > this.amount, 'more is refunded or reserved than the payment'],
      [refunded < 0 || reserved < 0, 'a balance is negative'],
    ]);
    return checks.filter(([wrong]) => wrong).map(([, why]) => why);
  }

  /** Nothing is booked that the gateway did not make, at the figures it made it. @param {any[]} refunds */
  bookedProblems(refunds) {
    /** @type {string[]} */
    const out = [];
    for (const r of refunds.filter((x) => x.status === 'processed')) {
      const id = r.gatewayRefundId;
      const own = !id || id.startsWith('manual:');
      const same = (/** @type {Made} */ x) => (own ? x.ours === String(r._id) : x.id === id);
      if (!this.made.some((x) => same(x) && x.amount === r.amount))
        out.push(
          `refund ${r._id} is booked as ${id ?? 'no id'} at ${r.amount}: the gateway made no such refund`,
        );
    }
    return out;
  }

  /**
   * Every refund the gateway made and we were told of is booked at its figures, or covered by an open review that blocks refunds on its
   * payment, or dismissed as "recorded elsewhere" by a person who read its latest figures, when it could not be booked and still cannot.
   * ("not_refunded" never covers: it is a claim about the gateway that the books cannot check, and any later report reopens it.)
   * @param {any} pay @param {any[]} refunds @param {any[]} exs
   */
  toldProblems(pay, refunds, exs) {
    /** @type {string[]} */
    const out = [];
    for (const g of this.made.filter((x) => x.told)) {
      const booked = refunds.filter((r) => r.status === 'processed' && r.gatewayRefundId === g.id);
      if (booked.length > 1) out.push(`${g.id} was booked ${booked.length} times`);
      const exact = booked.some((r) => r.amount === g.amount) && g.currency === 'INR';
      const names = (/** @type {any} */ e) =>
        e.gatewayRef === g.id || (g.ours && e.reference === g.ours);
      const blocking = exs.some(
        (e) =>
          e.status === 'open' &&
          names(e) &&
          BLOCKS.includes(e.reason) &&
          String(e.paymentId) === String(pay._id),
      );
      const latest = { amount: g.amount, currency: g.currency };
      const dismissed = exs
        .flatMap((e) => [e, ...(e.earlier ?? [])])
        .some(
          (e) =>
            (e.status === undefined || e.status === 'resolved') &&
            e.outcome === 'recorded_elsewhere' &&
            e.gatewayRef === g.id &&
            sameFigures(reportsOf(e).at(-1) ?? {}, latest),
        );
      const covered = exact || blocking || (dismissed && !fitsRefund(pay, g.amount, g.currency));
      if (!covered)
        out.push(
          `the gateway made ${g.id} (${g.amount} ${g.currency}) and told us: not booked at those figures, no review that blocks refunds is open, and no person dismissed it who saw these figures when it could not be booked`,
        );
    }
    return out;
  }

  /** A customer charged after the payment failed has an automatic refund. @param {any} pay @param {any[]} refunds */
  chargedProblems(pay, refunds) {
    const failed = ['failed', 'expired'].includes(String(pay?.status));
    return failed && !refunds.some((r) => r.orphan)
      ? ['the customer was charged after the payment failed: no refund and no review']
      : [];
  }

  /** @returns {Promise<string[]>} the problems found, ending with the trace to replay; empty when the books agree with the gateway */
  async play() {
    await this.capture();
    const steps = 5 + this.pick(6);
    for (let i = 0; i < steps; i += 1) {
      await this.randomStep();
      this.broken.push(...(await this.blockedProblems())); // after every step, not only at the end
    }
    await this.settleDown();
    const problems = await this.compare();
    return problems.length ? [...problems, `trace:\n  ${this.trace.join('\n  ')}`] : [];
  }
}

const started = Date.now();
/** Where a long run is: how many histories, how long, and how much memory the process holds (a leak shows as steady growth). @param {number} i */
const progress = (i) => {
  const m = process.memoryUsage();
  return `PROGRESS ${i} histories, ${Math.round((Date.now() - started) / 1000)} s, heap ${Math.round(m.heapUsed / 1e6)} MB, rss ${Math.round(m.rss / 1e6)} MB`;
};

describe(`random refund histories (seed ${BASE_SEED}, ${HISTORIES} histories)`, () => {
  it(
    'the books agree with the gateway, or a review is open for every difference',
    async () => {
      /** @type {string[]} */
      const failures = [];
      for (let i = 0; i < HISTORIES; i += 1) {
        const seed = BASE_SEED + i;
        if (i > 0 && i % 100 === 0) console.log(progress(i));
        const problems = await new History(seed).play();
        if (problems.length)
          failures.push(`HISTORY_SEED=${seed} HISTORIES=1\n${problems.join('\n')}`);
      }
      expect(failures, failures.join('\n\n')).toEqual([]);
    },
    Math.max(150_000, HISTORIES * 2500),
  );
});
