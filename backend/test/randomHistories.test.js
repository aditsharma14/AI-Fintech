// Seeded random histories of refunds against an independent record of the gateway: whatever the gateway moved and told us about must be booked at its own figures or have a review open (audit round 5, item 3).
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
import { resolveRefunds } from '../src/workers/refundResolver.js';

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
    /** @type {Made[]} */
    this.made = [];
    this.n = 0;
    this.amount = [50000, 80000, 120000][this.pick(3)];
    /** @type {any} */
    this.m = null;
    /** @type {any} */
    this.p = null;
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
    this.p = await pendingPayment(app, this.m.token, this.amount);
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
    for (const r of await Refund.find({ paymentId: this.p.id })) {
      const g = gateway.refunds.get(String(r._id));
      if (g && !this.made.some((x) => x.ours === String(r._id)))
        this.made.push({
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
    const ask = [5000, 12000, 20000, 30000, this.amount][this.pick(5)];
    this.say(`we ask a refund of ${ask} (${mode})`);
    gateway.setRefundMode(mode);
    await request(app)
      .post(`/api/v1/payments/${this.p.id}/refunds`)
      .set(this.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ amount: ask });
    gateway.setRefundMode('ok');
    if (mode === 'timeout_before_processing' && this.chance(0.5)) await this.gatewayActsLater();
    await this.syncOurs();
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
    if (ex.reason === 'refund_after_release') return ['book_refund', 'recorded_elsewhere'];
    if (ex.reason === 'refund_unknown' || ex.reason === 'refund_repeated')
      return g ? ['book_external_refund'] : [];
    if (ex.reason !== 'refund_mismatch') return [];
    const ours = g ?? this.made.find((x) => x.ours === ex.reference);
    if (!ours) return ['release'];
    const asked = ours.amount === ex.expected && ours.currency === 'INR';
    return asked ? ['settle'] : ['book_gateway_amount'];
  }

  /** @param {InstanceType<typeof ReconException>} ex @param {string} outcome @returns {Promise<number>} the status */
  async resolveWith(ex, outcome) {
    this.say(`a person resolves ${ex.reason} ${ex.reference} with ${outcome}`);
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex._id}/resolve`)
      .set(this.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ note: `seed ${this.seed}`, outcome });
    this.say(`  -> ${res.status} ${res.body?.error?.code ?? ''}`);
    if (res.status === 200 && outcome === 'recorded_elsewhere')
      for (const g of this.made) if (g.id === ex.gatewayRef) g.decided = true;
    return res.status;
  }

  /** A person goes through what is open and records what the gateway really did (or leaves it open when the books refuse it). */
  async human() {
    for (const ex of await ReconException.find({ merchantId: this.m.merchantId, status: 'open' })) {
      for (const outcome of this.triesFor(ex))
        if ((await this.resolveWith(ex, outcome)) === 200) break;
    }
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
    for (const g of this.made) {
      const r = g.ours ? await Refund.findById(g.ours) : null;
      if (r && r.status !== 'failed') g.told = true; // the system asked the gateway, and learned its answer
    }
    await this.human();
  }

  /** The books against the gateway's record. @returns {Promise<string[]>} what differs, empty when it agrees */
  async compare() {
    const pay = await Payment.findById(this.p.id);
    const refunds = await Refund.find({ paymentId: this.p.id });
    const exs = await ReconException.find({ merchantId: this.m.merchantId });
    const books = await getBalances(this.m.merchantId);
    return [
      ...this.sumsProblems(pay, refunds, books),
      ...this.bookedProblems(refunds),
      ...this.toldProblems(refunds, exs),
      ...this.chargedProblems(pay, refunds),
    ];
  }

  /** @param {any} pay @param {any[]} refunds @param {Awaited<ReturnType<typeof getBalances>>} books */
  sumsProblems(pay, refunds, books) {
    const refunded = Number(pay?.refundedAmount);
    const reserved = Number(pay?.refundPending);
    const payable = books.accounts.find((a) => a.account === 'refunds_payable')?.balance ?? 0;
    const waiting = sumOf(refunds, ['pending', 'unknown']);
    const waitingWithOrphans = refunds
      .filter((r) => ['pending', 'unknown'].includes(r.status))
      .reduce((n, r) => n + r.amount, 0);
    const checks = /** @type {Array<[boolean, string]>} */ ([
      [!books.balanced, 'the ledger does not balance'],
      [
        payable !== waitingWithOrphans,
        `refunds_payable ${payable} != refunds waiting ${waitingWithOrphans}`,
      ],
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
   * Every refund the gateway made and we were told of is booked exactly, or has a review open, or a person recorded it as handled elsewhere.
   * @param {any[]} refunds @param {any[]} exs
   */
  toldProblems(refunds, exs) {
    /** @type {string[]} */
    const out = [];
    for (const g of this.made.filter((x) => x.told)) {
      const booked = refunds.filter((r) => r.status === 'processed' && r.gatewayRefundId === g.id);
      if (booked.length > 1) out.push(`${g.id} was booked ${booked.length} times`);
      const exact = booked.some((r) => r.amount === g.amount) && g.currency === 'INR';
      const names = (/** @type {any} */ e) =>
        e.gatewayRef === g.id || (g.ours && e.reference === g.ours);
      const open = exs.some((e) => e.status === 'open' && names(e));
      if (!exact && !open && !g.decided)
        out.push(
          `the gateway made ${g.id} (${g.amount} ${g.currency}) and told us: not booked at those figures, and no review is open`,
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
    for (let i = 0; i < steps; i += 1) await this.randomStep();
    await this.settleDown();
    const problems = await this.compare();
    return problems.length ? [...problems, `trace:\n  ${this.trace.join('\n  ')}`] : [];
  }
}

describe(`random refund histories (seed ${BASE_SEED}, ${HISTORIES} histories)`, () => {
  it(
    'the books agree with the gateway, or a review is open for every difference',
    async () => {
      /** @type {string[]} */
      const failures = [];
      for (let i = 0; i < HISTORIES; i += 1) {
        const seed = BASE_SEED + i;
        const problems = await new History(seed).play();
        if (problems.length)
          failures.push(`HISTORY_SEED=${seed} HISTORIES=1\n${problems.join('\n')}`);
      }
      expect(failures, failures.join('\n\n')).toEqual([]);
    },
    Math.max(150_000, HISTORIES * 1000),
  );
});
