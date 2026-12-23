// Model-based test (S5): random command sequences against the real payment/refund services, compared after every step
// with a small in-memory model of the rules. The model is written from the rules in docs/state-machine.md, not from the code.
// Seed: fixed in CI (reproducible); locally a fresh seed is printed, and FC_SEED=<n> replays a failure.
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import fc from 'fast-check';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, event, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import * as refundService from '../src/services/refundService.js';
import { getBalances } from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';

const AMOUNT = 10000;
const seed = Number(process.env.FC_SEED ?? (process.env.CI ? 20261215 : Date.now() % 2 ** 31));

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  console.log(`payments.model: seed=${seed} (FC_SEED=${seed} replays it)`);
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** @typedef {{ status: string, refunded: number, pending: number, refunds: Array<{ id: string, amount: number, state: 'pending' | 'done' | 'failed' }> }} Model */
/** @typedef {{ merchantId: string, payment: { id: string, gatewayPaymentId: string, amount: number } }} Real */

/** @param {Model} m */
const open = (m) => m.refunds.filter((r) => r.state === 'pending');
const refundable = (/** @type {Model} */ m) =>
  m.status === 'captured' || m.status === 'partially_refunded';

/** @param {Model} m @param {Real} r */
async function agree(m, r) {
  const p = await Payment.findById(r.payment.id).lean();
  expect({ status: p?.status, refunded: p?.refundedAmount, pending: p?.refundPending }).toEqual({
    status: m.status,
    refunded: m.refunded,
    pending: m.pending,
  });
}

/** @type {Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>>} */
const commands = [
  fc.constant({
    check: () => true,
    toString: () => 'capture',
    async run(/** @type {Model} */ m, /** @type {Real} */ r) {
      await postWebhook(app, 'swiftpay', capturedEvent(r.payment));
      if (m.status === 'pending') m.status = 'captured';
      await agree(m, r);
    },
  }),
  fc.constant({
    check: () => true,
    toString: () => 'fail',
    async run(/** @type {Model} */ m, /** @type {Real} */ r) {
      await postWebhook(
        app,
        'swiftpay',
        event('payment.failed', { gatewayPaymentId: r.payment.gatewayPaymentId }),
      );
      if (m.status === 'pending') m.status = 'failed';
      await agree(m, r);
    },
  }),
  // offset 0 asks for exactly what is left, +1 for one paisa too much, -1 for one paisa less: the edges of the rule.
  fc
    .oneof(
      fc
        .integer({ min: 1, max: 12000 })
        .map((a) => /** @type {(left: number) => number} */ (() => a)),
      fc
        .constantFrom(0, 1, -1)
        .map((d) => /** @type {(left: number) => number} */ ((left) => left + d)),
    )
    .map((pick) => ({
      check: () => true,
      toString: () => 'reserve',
      async run(/** @type {Model} */ m, /** @type {Real} */ r) {
        const amount = Math.max(1, pick(AMOUNT - m.refunded - m.pending));
        const left = AMOUNT - m.refunded - m.pending;
        const shouldWork = refundable(m) && amount <= left;
        const out = await refundService
          .reserveRefund(r.merchantId, r.payment.id, amount, 'model')
          .then(
            (x) => ({ ok: true, id: String(x.id) }),
            (e) => ({ ok: false, status: e.status }),
          );
        expect(out.ok).toBe(shouldWork);
        if (out.ok && 'id' in out) {
          m.pending += amount;
          m.refunds.push({ id: out.id, amount, state: 'pending' });
        } else if (!refundable(m)) {
          expect(out).toMatchObject({ status: 409 });
        } else {
          expect(out).toMatchObject({ status: 400 });
        }
        await agree(m, r);
      },
    })),
  fc.nat().map((k) => ({
    check: (/** @type {Model} */ m) => open(m).length > 0,
    toString: () => `settle(#${k})`,
    async run(/** @type {Model} */ m, /** @type {Real} */ r) {
      const target = open(m)[k % open(m).length];
      await postWebhook(
        app,
        'swiftpay',
        event('refund.processed', {
          currency: 'INR',
          gatewayPaymentId: r.payment.gatewayPaymentId,
          refundId: `gwr_${target.id}`,
          reference: target.id,
          amount: target.amount,
        }),
      );
      target.state = 'done';
      m.pending -= target.amount;
      m.refunded += target.amount;
      m.status = m.refunded === AMOUNT ? 'refunded' : 'partially_refunded';
      await agree(m, r);
    },
  })),
  fc.nat().map((k) => ({
    check: (/** @type {Model} */ m) => open(m).length > 0,
    toString: () => `cancel(#${k})`,
    async run(/** @type {Model} */ m, /** @type {Real} */ r) {
      const target = open(m)[k % open(m).length];
      await refundService.cancelReservation(r.merchantId, target.id);
      target.state = 'failed';
      m.pending -= target.amount;
      await agree(m, r);
    },
  })),
];

describe('payment and refund services against a model', () => {
  it('agree after every command; the ledger stays balanced and consistent', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 14 }), async (cmds) => {
        const m = await registerMerchant(app);
        const payment = await pendingPayment(app, m.token, AMOUNT);
        /** @type {{ model: Model, real: Real }} */
        const s = {
          model: { status: 'pending', refunded: 0, pending: 0, refunds: [] },
          real: { merchantId: m.merchantId, payment },
        };
        await fc.asyncModelRun(() => s, cmds);
        expect((await getBalances(m.merchantId)).balanced).toBe(true);
        expect(await checkInvariants()).toEqual([]);
      }),
      { seed, numRuns: Number(process.env.FC_RUNS ?? 25) },
    );
  }, 300_000);
});
