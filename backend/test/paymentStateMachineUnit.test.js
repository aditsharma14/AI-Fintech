// State machine refusals and messages: unknown states, missing payment, lost update race.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { pendingPayment } from './helpers/webhooks.js';
import * as sm from '../src/services/paymentStateMachine.js';
import * as paymentRepo from '../src/repositories/paymentRepo.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);
afterEach(() => vi.restoreAllMocks());

describe('canTransition / assertTransition', () => {
  it('an unknown source state can go nowhere', () => {
    expect(sm.canTransition(/** @type {any} */ ('bogus'), 'pending')).toBe(false);
    expect(sm.canTransition(/** @type {any} */ ('bogus'), /** @type {any} */ ('bogus'))).toBe(
      false,
    );
  });

  it('exactly these moves are legal; every other pair is refused (the spec, not read from the code)', () => {
    const legal = new Set([
      'created>pending',
      'created>failed',
      'pending>captured',
      'pending>failed',
      'pending>expired',
      'captured>partially_refunded',
      'captured>refunded',
      'partially_refunded>partially_refunded',
      'partially_refunded>refunded',
    ]);
    const states = /** @type {any[]} */ ([
      'created',
      'pending',
      'captured',
      'partially_refunded',
      'refunded',
      'failed',
      'expired',
    ]);
    expect(Object.keys(sm.TRANSITIONS).sort()).toEqual([...states].sort());
    for (const from of states)
      for (const to of states)
        expect(sm.canTransition(from, to), `${from} -> ${to}`).toBe(legal.has(`${from}>${to}`));
  });

  it('a refused move is 409 INVALID_TRANSITION and names both states', () => {
    const err = (() => {
      try {
        sm.assertTransition('failed', 'captured');
      } catch (e) {
        return /** @type {any} */ (e);
      }
    })();
    expect(err).toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
    expect(err.message).toBe('Cannot move payment from failed to captured');
  });
});

describe('transition', () => {
  it('a payment that does not exist is 404 Payment not found', async () => {
    const m = await registerMerchant(app);
    const err = await sm
      .transition(m.merchantId, String(new mongoose.Types.ObjectId()), 'captured', { reason: 'x' })
      .catch((e) => e);
    expect(err).toMatchObject({ status: 404 });
    expect(err.message).toBe('Payment not found');
  });

  it('losing the optimistic update is 409 CONCURRENT_UPDATE with a retry hint', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 1000);
    vi.spyOn(paymentRepo, 'conditionalUpdate').mockResolvedValue(null);
    const err = await sm
      .transition(m.merchantId, p.id, 'captured', { reason: 'x' })
      .catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'CONCURRENT_UPDATE' });
    expect(err.message).toBe('Payment was modified concurrently, retry');
  });

  it('a legal move records the reason in the history and returns the updated payment', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 1000);
    const out = await sm.transition(m.merchantId, p.id, 'failed', { reason: 'gateway said no' });
    expect(out.status).toBe('failed');
    expect(out.history.at(-1)).toMatchObject({
      from: 'pending',
      to: 'failed',
      reason: 'gateway said no',
    });
  });
});
