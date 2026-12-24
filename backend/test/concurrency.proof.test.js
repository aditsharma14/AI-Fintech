// Concurrency proof (S6): two real OS processes hit the same payments at the same moment with duplicate and conflicting
// webhooks and competing refund reservations. Each payment's recorded history (who asked what, when, what came back) must be
// linearizable against the sequential rules, and the money invariants must hold. See docs/sde3/concurrency-proofs.md.
import { spawn } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { capturedEvent, event, pendingPayment } from './helpers/webhooks.js';
import { linearizable } from './helpers/linearize.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { getBalances } from '../src/services/ledgerService.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';

const AMOUNT = 10000;
const ROUNDS = Number(process.env.CONC_ROUNDS ?? 4);
const PAYMENTS = 3;

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** A tiny seeded generator so a failing round can be replayed. @param {number} seed */
const rng = (seed) => () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;

/** Runs one worker process to completion once `go` is sent; resolves with its history. @param {any} job */
function worker(job) {
  const child = spawn(process.execPath, ['test/helpers/concurrencyChild.mjs'], {
    env: { ...process.env, JOB: JSON.stringify(job) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  /** @type {() => void} */
  let ready = () => {};
  const isReady = new Promise((r) => (ready = () => r(undefined)));
  child.stdout.on('data', (d) => {
    out += d;
    if (out.startsWith('ready\n')) ready();
  });
  const done = new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`worker ${job.proc} exited ${code}`));
      const line = out.split('\n').find((l) => l.startsWith('['));
      resolve(JSON.parse(line ?? '[]'));
    });
  });
  return { isReady, go: () => child.stdin.write('go\n'), done };
}

/** The sequential rules for one payment. @typedef {{ status: string, refunded: number, pending: number }} S */
/** @param {S} s @param {any} op @returns {S | null} */
function stepEvent(s, op) {
  if (op.result !== 'accepted') return null;
  if (s.status !== 'pending') return s;
  const to = { capture: 'captured', fail: 'failed' }[/** @type {'capture' | 'fail'} */ (op.name)];
  return to ? { ...s, status: to } : s;
}

/** @param {S} s @param {any} op @returns {S | null} */
function stepReserve(s, op) {
  const refundable = s.status === 'captured' || s.status === 'partially_refunded';
  const fits = op.amount <= AMOUNT - s.refunded - s.pending;
  if (op.result === 'ok')
    return refundable && fits ? { ...s, pending: s.pending + op.amount } : null;
  const expected = refundable ? 'error:400' : 'error:409';
  return op.result === expected && !(refundable && fits) ? s : null;
}

/** @param {S} s @param {any} op @returns {S | null} */
function step(s, op) {
  if (op.kind === 'event') return stepEvent(s, op);
  if (op.kind === 'reserve') return stepReserve(s, op);
  const same = op.status === s.status && op.refunded === s.refunded && op.pending === s.pending;
  return same ? s : null;
}

describe('two worker processes on the same payments', () => {
  for (let round = 1; round <= ROUNDS; round++) {
    it(`round ${round}: every payment's history is linearizable and the ledger is consistent`, async () => {
      const rand = rng(20261215 + round);
      const m = await registerMerchant(app);
      const payments = [];
      for (let i = 0; i < PAYMENTS; i++) payments.push(await pendingPayment(app, m.token, AMOUNT));
      const dbName = mongoose.connection.name;
      const url = /** @type {string} */ (process.env.TEST_MONGO_URL);

      /** @type {any[][]} */
      const ops = [[], []];
      payments.forEach((p, i) => {
        const shared = `evt_cap_${round}_${i}`;
        const reserve = (/** @type {number} */ wave) => ({
          kind: 'reserve',
          wave,
          merchantId: m.merchantId,
          paymentId: p.id,
          amount: 1000 + Math.floor(rand() * 5000),
        });
        const ev = (/** @type {string} */ name, /** @type {any} */ body, wave = 0) => ({
          kind: 'event',
          wave,
          name,
          paymentId: p.id,
          body,
        });
        ops[0].push(ev('capture', capturedEvent(p, shared)), reserve(0), reserve(1), reserve(1));
        ops[1].push(ev('capture', capturedEvent(p, shared)), reserve(0), reserve(1), reserve(1));
        // Half of the payments also see a conflicting failure notice from one process.
        if (i % 2 === 0)
          ops[round % 2].push(
            ev(
              'fail',
              event(
                'payment.failed',
                { gatewayPaymentId: p.gatewayPaymentId },
                `evt_fail_${round}_${i}`,
              ),
              Math.floor(rand() * 2),
            ),
          );
        ops[(round + 1) % 2].push(
          ev('capture', capturedEvent(p, `evt_cap2_${round}_${i}`), Math.floor(rand() * 2)),
        );
      });
      for (const list of ops) list.sort(() => rand() - 0.5);

      const a = worker({
        proc: 'A',
        url,
        dbName,
        ops: ops[0].map((o, k) => ({ ...o, id: `A${k}` })),
      });
      const b = worker({
        proc: 'B',
        url,
        dbName,
        ops: ops[1].map((o, k) => ({ ...o, id: `B${k}` })),
      });
      await Promise.all([a.isReady, b.isReady]);
      a.go();
      b.go();
      const history = /** @type {any[]} */ ([...(await a.done), ...(await b.done)]);
      const finishedAt = Math.max(...history.map((h) => h.end));

      const overlaps = history.filter((x) =>
        history.some((y) => y.proc !== x.proc && y.start < x.end && x.start < y.end),
      ).length;
      const refused = history.filter((h) => h.result?.startsWith('error')).length;
      console.log(
        `round ${round}: ${history.length} ops, ${overlaps} overlap the other process, ${refused} refused`,
      );
      expect(overlaps).toBeGreaterThan(0);

      let refundsOk = 0;
      for (const p of payments) {
        const mine = history.filter((h) => h.paymentId === p.id);
        const row = await Payment.findById(p.id).lean();
        const final = {
          id: 'final',
          kind: 'final',
          start: finishedAt + 1,
          end: finishedAt + 2,
          status: row?.status,
          refunded: row?.refundedAmount,
          pending: row?.refundPending,
        };
        const ok = linearizable(
          [...mine, final],
          { status: 'pending', refunded: 0, pending: 0 },
          step,
          (s) => `${s.status}/${s.refunded}/${s.pending}`,
        );
        expect(
          ok,
          `history of payment ${p.id} is not linearizable:\n${JSON.stringify([...mine, final], null, 1)}`,
        ).toBe(true);
        const reserved = mine.filter((h) => h.kind === 'reserve' && h.result === 'ok');
        refundsOk += reserved.length;
        // A capture that arrives after the payment failed reserves one automatic refund (D69): it is not one of the reservations counted here, and there is never more than one.
        expect(await Refund.countDocuments({ paymentId: p.id, orphan: { $ne: true } })).toBe(
          reserved.length,
        );
        expect(await Refund.countDocuments({ paymentId: p.id, orphan: true })).toBeLessThanOrEqual(
          1,
        );
        expect(row?.refundPending).toBe(reserved.reduce((n, h) => n + h.amount, 0));
        expect(row?.refundPending ?? 0).toBeLessThanOrEqual(AMOUNT);
      }
      expect((await getBalances(m.merchantId)).balanced).toBe(true);
      expect(await checkInvariants()).toEqual([]);
      expect(refundsOk).toBeGreaterThan(0);
    }, 120_000);
  }
});
