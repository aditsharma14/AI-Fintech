// Model-based money test (Phase 1): random sequences over two tenants x one payment covering capture, failure, expiry,
// late capture, refunds, disputes, duplicate and reordered webhooks. After EVERY step each tenant's whole ledger must equal
// an independent model of the rules (not the code), refunds never exceed captures, and tenants never mix.
// Failing seeds are saved to test/fixtures/money-failing-seeds.json and replayed on every run (FC_SEED replays one).
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import fc from 'fast-check';
import { readFileSync, writeFileSync } from 'node:fs';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, event, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import * as refundService from '../src/services/refundService.js';
import { transition } from '../src/services/paymentStateMachine.js';
import { getBalances } from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { computeFees } from '../src/lib/fees.js';

const A = 10000;
const { fee: FEE, gst: GST } = computeFees(A);
const SEEDS_FILE = new URL('./fixtures/money-failing-seeds.json', import.meta.url);
const seed = Number(process.env.FC_SEED ?? (process.env.CI ? 20261222 : Date.now() % 2 ** 31));

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  console.log(`money.model: seed=${seed} (FC_SEED=${seed} replays it)`);
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** @typedef {{ status: string, refunded: number, pending: number, refunds: Array<{ id: string, amount: number, state: 'pending' | 'done' | 'failed' }>, dispute: null | { amount: number, status: 'opened' | 'won' | 'lost' }, deferred: null | { kind: 'won' | 'lost', amount: number }, orphan: null | 'pending' | 'done', disputed: number }} PModel */
/** @typedef {{ merchantId: string, payment: { id: string, gatewayPaymentId: string, amount: number } }} PReal */
/** @typedef {{ models: PModel[], reals: PReal[], sent: Array<object> }} World */

/** How often each scenario was reached, so a green run cannot be vacuous. */
const reached = {
  captured: 0,
  orphanPending: 0,
  orphanDone: 0,
  refundDone: 0,
  won: 0,
  lost: 0,
  deferredApplied: 0,
  replay: 0,
  refundBlockedByDispute: 0,
};

const CAPTURED = ['captured', 'partially_refunded', 'refunded'];
const open = (/** @type {PModel} */ m) => m.refunds.filter((r) => r.state === 'pending');
const disputeId = (/** @type {PReal} */ r) => `dp_${r.payment.gatewayPaymentId}`;

/** Expected ledger for one tenant, derived from the model alone. @param {PModel[]} models */
function expectedBalances(models) {
  const e = { merchant_balance: 0, gateway_receivable: 0, refunds_payable: 0, disputes_held: 0 };
  let captured = 0;
  for (const m of models) {
    if (CAPTURED.includes(m.status)) {
      captured += 1;
      e.merchant_balance += A - m.pending - m.refunded - m.disputed;
      e.gateway_receivable +=
        A - FEE - GST - m.refunded - (m.dispute?.status === 'lost' ? m.dispute.amount : 0);
      e.refunds_payable += m.pending;
      e.disputes_held += m.dispute?.status === 'opened' ? m.dispute.amount : 0;
    }
    if (m.orphan === 'pending') {
      e.gateway_receivable += A;
      e.refunds_payable += A;
    }
  }
  return {
    ...e,
    fees_expense: captured * FEE,
    gst_on_fees: captured * GST,
    customer_clearing: 0,
    bank: 0,
  };
}

/** Every invariant, for every tenant, after one step. @param {World} w */
async function check(w) {
  for (const merchantId of new Set(w.reals.map((r) => r.merchantId))) {
    const idx = w.reals.map((r, i) => (r.merchantId === merchantId ? i : -1)).filter((i) => i >= 0);
    const all = await getBalances(merchantId);
    expect(all.balanced).toBe(true); // trial balance zero
    const got = Object.fromEntries(all.accounts.map((a) => [a.account, a.balance]));
    expect(got).toMatchObject(expectedBalances(idx.map((i) => w.models[i]))); // nothing appears or disappears, tenants never mix
  }
  for (const [i, r] of w.reals.entries()) {
    const p = await Payment.findById(r.payment.id).lean();
    const m = w.models[i];
    expect({
      s: p?.status,
      r: p?.refundedAmount,
      q: p?.refundPending,
      d: p?.disputedAmount ?? 0,
    }).toEqual({
      s: m.status,
      r: m.refunded,
      q: m.pending,
      d: m.disputed,
    });
    const processed = await Refund.find({
      paymentId: r.payment.id,
      status: 'processed',
      orphan: { $ne: true },
    }).lean();
    expect(processed.reduce((s, x) => s + x.amount, 0)).toBeLessThanOrEqual(A); // refunds never exceed the capture
    expect(
      await JournalEntry.countDocuments({
        merchantId: { $ne: r.merchantId },
        reference: r.payment.id,
      }),
    ).toBe(0);
  }
}

/** @param {World} w @param {number} i @param {object} body */
async function send(w, i, body) {
  w.sent.push({ i, body });
  return postWebhook(app, 'swiftpay', body);
}

/** @param {string} name @param {(m: PModel) => boolean} ok @param {(w: World, i: number) => Promise<void>} run */
const cmd = (name, ok, run) =>
  fc.nat(1).map((i) => ({
    check: (/** @type {World} */ w) => ok(w.models[i]),
    toString: () => `${name}(p${i})`,
    run: async (/** @type {World} */ w) => {
      await run(w, i);
      await check(w);
    },
  }));

const base = [
  cmd(
    'capture',
    () => true,
    async (w, i) => {
      const m = w.models[i];
      await send(w, i, capturedEvent(w.reals[i].payment));
      if (m.status === 'pending') {
        m.status = 'captured';
        reached.captured += 1;
      } else if ((m.status === 'expired' || m.status === 'failed') && !m.orphan) {
        m.orphan = 'pending'; // D69
        reached.orphanPending += 1;
      }
    },
  ),
  cmd(
    'fail',
    (m) => m.status === 'pending',
    async (w, i) => {
      await send(
        w,
        i,
        event('payment.failed', { gatewayPaymentId: w.reals[i].payment.gatewayPaymentId }),
      );
      w.models[i].status = 'failed';
    },
  ),
  cmd(
    'expire',
    (m) => m.status === 'pending',
    async (w, i) => {
      await transition(w.reals[i].merchantId, w.reals[i].payment.id, 'expired', {
        reason: 'model',
      });
      w.models[i].status = 'expired';
    },
  ),
  cmd(
    'replay',
    () => true,
    async (w, i) => {
      const prior = w.sent[(i * 7 + w.sent.length) % Math.max(1, w.sent.length)];
      if (prior) reached.replay += 1;
      if (prior) await postWebhook(app, 'swiftpay', /** @type {{ body: object }} */ (prior).body); // same event id: no effect
    },
  ),
  cmd(
    'settleOrphan',
    (m) => m.orphan === 'pending',
    async (w, i) => {
      const refund = await Refund.findOne({ paymentId: w.reals[i].payment.id, orphan: true });
      await send(
        w,
        i,
        event('refund.processed', {
          currency: 'INR',
          gatewayPaymentId: w.reals[i].payment.gatewayPaymentId,
          refundId: `gwr_${refund?._id}`,
          reference: String(refund?._id),
          amount: A,
        }),
      );
      w.models[i].orphan = 'done';
      reached.orphanDone += 1;
    },
  ),
  fc
    .tuple(fc.nat(1), fc.oneof(fc.integer({ min: 1, max: 12000 }), fc.constantFrom(0, 1, -1)))
    .map(([i, pick]) => ({
      check: (/** @type {World} */ w) =>
        CAPTURED.includes(w.models[i].status) || w.models[i].status === 'pending',
      toString: () => `reserve(p${i}, ${pick})`,
      run: async (/** @type {World} */ w) => {
        const m = w.models[i];
        const left = A - m.refunded - m.pending - m.disputed;
        const amount = pick <= 1 && pick >= -1 ? Math.max(1, left + pick) : pick;
        const should =
          (m.status === 'captured' || m.status === 'partially_refunded') && amount <= left;
        const out = await refundService
          .reserveRefund(w.reals[i].merchantId, w.reals[i].payment.id, amount, 'model')
          .then(
            (x) => ({ ok: true, id: String(x.id) }),
            (e) => ({ ok: false, status: e.status }),
          );
        expect(out.ok).toBe(should);
        if (!out.ok && m.disputed > 0 && amount <= A - m.refunded - m.pending)
          reached.refundBlockedByDispute += 1;
        if (out.ok && 'id' in out) {
          m.pending += amount;
          m.refunds.push({ id: out.id, amount, state: 'pending' });
        }
        await check(w);
      },
    })),
  cmd(
    'settleRefund',
    (m) => open(m).length > 0,
    async (w, i) => {
      const m = w.models[i];
      const t = open(m)[w.sent.length % open(m).length];
      await send(
        w,
        i,
        event('refund.processed', {
          currency: 'INR',
          gatewayPaymentId: w.reals[i].payment.gatewayPaymentId,
          refundId: `gwr_${t.id}`,
          reference: t.id,
          amount: t.amount,
        }),
      );
      t.state = 'done';
      reached.refundDone += 1;
      m.pending -= t.amount;
      m.refunded += t.amount;
      m.status = m.refunded === A ? 'refunded' : 'partially_refunded';
    },
  ),
  cmd(
    'cancelRefund',
    (m) => open(m).length > 0,
    async (w, i) => {
      const m = w.models[i];
      const t = open(m)[w.sent.length % open(m).length];
      await refundService.cancelReservation(w.reals[i].merchantId, t.id);
      t.state = 'failed';
      m.pending -= t.amount;
    },
  ),
  fc
    .tuple(fc.nat(1), fc.oneof(fc.integer({ min: 1, max: A + 1 }), fc.constant(1234)))
    .map(([i, amount]) => ({
      check: (/** @type {World} */ w) => CAPTURED.includes(w.models[i].status),
      toString: () => `disputeOpen(p${i}, ${amount})`,
      run: async (/** @type {World} */ w) => {
        const m = w.models[i];
        const r = w.reals[i];
        await send(
          w,
          i,
          event('dispute.opened', {
            gatewayPaymentId: r.payment.gatewayPaymentId,
            disputeId: disputeId(r),
            currency: 'INR',
            amount,
          }),
        );
        if (!m.dispute && amount <= A) {
          m.dispute = { amount, status: 'opened' };
          m.disputed += amount;
          const d = m.deferred; // a close that arrived first is applied now, if it is for the same amount
          m.deferred = null;
          if (d && d.amount === amount) {
            closeModel(m, d.kind);
            reached.deferredApplied += 1;
          }
        }
        await check(w);
      },
    })),
  fc.tuple(fc.nat(1), fc.constantFrom('won', 'lost')).map(([i, kind]) => ({
    check: (/** @type {World} */ w) => CAPTURED.includes(w.models[i].status),
    toString: () => `disputeClose(p${i}, ${kind})`,
    run: async (/** @type {World} */ w) => {
      const m = w.models[i];
      const r = w.reals[i];
      const amount = m.dispute?.amount ?? 1234;
      await send(
        w,
        i,
        event(`dispute.${kind}`, {
          gatewayPaymentId: r.payment.gatewayPaymentId,
          disputeId: disputeId(r),
          currency: 'INR',
          amount,
        }),
      );
      if (m.dispute?.status === 'opened') closeModel(m, /** @type {'won' | 'lost'} */ (kind));
      else if (!m.dispute && !m.deferred)
        m.deferred = { kind: /** @type {'won' | 'lost'} */ (kind), amount };
      await check(w);
    },
  })),
];

// fc.commands picks uniformly, so the useful commands are repeated: capture and the money moves are more likely than the
// two terminal ones (fail, expire), which would otherwise end most sequences early.
const WEIGHTS = [4, 1, 1, 1, 2, 3, 3, 1, 4, 4]; // capture, fail, expire, replay, settleOrphan, reserve, settleRefund, cancel, open, close
const commands = base.flatMap((c, k) => Array.from({ length: WEIGHTS[k] }, () => c));

/** @param {PModel} m @param {'won' | 'lost'} kind */
function closeModel(m, kind) {
  if (!m.dispute) return;
  m.dispute.status = kind;
  reached[kind] += 1;
  if (kind === 'won') m.disputed -= m.dispute.amount;
}

const fresh = async () => {
  const merchants = [await registerMerchant(app), await registerMerchant(app)];
  /** @type {World} */
  const w = { models: [], reals: [], sent: [] };
  for (const m of [merchants[0], merchants[1]]) {
    w.reals.push({ merchantId: m.merchantId, payment: await pendingPayment(app, m.token, A) });
    w.models.push({
      status: 'pending',
      refunded: 0,
      pending: 0,
      refunds: [],
      dispute: null,
      deferred: null,
      orphan: null,
      disputed: 0,
    });
  }
  return w;
};

const property = () =>
  fc.asyncProperty(fc.commands(commands, { maxCommands: 30, size: 'max' }), async (cmds) => {
    const w = await fresh();
    await fc.asyncModelRun(() => ({ model: w, real: w }), cmds);
    expect(await checkInvariants()).toEqual([]);
  });

describe('money model: two tenants, one payment each, every kind of event', () => {
  it('saved failing seeds replay clean', async () => {
    /** @type {Array<{ seed: number, path: string }>} */
    const saved = JSON.parse(readFileSync(SEEDS_FILE, 'utf8'));
    for (const s of saved) await fc.assert(property(), { seed: s.seed, path: s.path, numRuns: 1 });
  }, 300_000);

  it('the ledger equals the model after every command', async () => {
    try {
      await fc.assert(property(), {
        seed,
        numRuns: Number(process.env.FC_RUNS ?? (process.env.CI ? 25 : 12)),
      });
      // Not vacuous: every scenario was reached. Deterministic only with the fixed CI seed; a random local seed may miss a
      // rare one. It lives in this test, not a separate one, because the flake-guard job shuffles test order.
      console.log('money.model reached', JSON.stringify(reached));
      if (process.env.CI)
        for (const [name, n] of Object.entries(reached)) expect(n, name).toBeGreaterThan(0);
    } catch (err) {
      const m = /seed: (-?\d+), path: "([^"]+)"/.exec(String(/** @type {Error} */ (err).message));
      if (m && !process.env.CI) {
        const saved = JSON.parse(readFileSync(SEEDS_FILE, 'utf8'));
        saved.push({ seed: Number(m[1]), path: m[2], savedAt: new Date().toISOString() });
        writeFileSync(SEEDS_FILE, `${JSON.stringify(saved, null, 2)}\n`);
      }
      throw err;
    }
  }, 600_000);
});
