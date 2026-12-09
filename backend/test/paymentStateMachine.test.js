// Table-driven coverage of EVERY (from, to) pair: legal ones pass, illegal ones throw 409 INVALID_TRANSITION.
import { describe, it, expect } from 'vitest';
import {
  TRANSITIONS,
  assertTransition,
  canTransition,
} from '../src/services/paymentStateMachine.js';

const STATES = /** @type {Array<keyof typeof TRANSITIONS>} */ (Object.keys(TRANSITIONS));

const LEGAL = new Set([
  'created>pending',
  'pending>captured',
  'pending>failed',
  'created>failed',
  'pending>expired',
  'captured>partially_refunded',
  'captured>refunded',
  'partially_refunded>partially_refunded',
  'partially_refunded>refunded',
]);

describe('payment state machine', () => {
  it('knows all 7 states', () => {
    expect(STATES.sort()).toEqual(
      [
        'captured',
        'created',
        'expired',
        'failed',
        'partially_refunded',
        'pending',
        'refunded',
      ].sort(),
    );
  });

  const pairs = STATES.flatMap((from) => STATES.map((to) => /** @type {const} */ ([from, to])));
  it.each(pairs)('%s -> %s', (from, to) => {
    if (LEGAL.has(`${from}>${to}`)) {
      expect(canTransition(from, to)).toBe(true);
      expect(() => assertTransition(from, to)).not.toThrow();
    } else {
      expect(canTransition(from, to)).toBe(false);
      expect(() => assertTransition(from, to)).toThrow(
        expect.objectContaining({ status: 409, code: 'INVALID_TRANSITION' }),
      );
    }
  });

  it('terminal states have no exits', () => {
    for (const s of /** @type {const} */ (['failed', 'expired', 'refunded']))
      expect(TRANSITIONS[s]).toEqual([]);
  });
});
