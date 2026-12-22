// Gateway fee and GST in integer paise: the stated rounding rule (D72) holds for every amount (property tests).
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { computeFees } from '../src/lib/fees.js';

describe('computeFees rounding rule: fee = round_half_up(A x 2%), gst = round_half_up(fee x 18%) on the ROUNDED fee', () => {
  it.each([
    [1, 0, 0],
    [24, 0, 0], // 0.48 rounds down
    [25, 1, 0], // 0.50 rounds UP (half-up)
    [74, 1, 0], // 1.48
    [75, 2, 0], // 1.50
    [100, 2, 0], // 2 x 18% = 0.36
    [2500, 50, 9],
    [100000, 2000, 360],
    [12345, 247, 44], // 246.9 -> 247; 247 x 18% = 44.46 -> 44
  ])('A=%i gives fee %i and gst %i', (amount, fee, gst) => {
    expect(computeFees(amount)).toEqual({ fee, gst });
  });

  it('is integer, non-negative, never more than the amount, and monotonic in the amount', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000_000_000 }), (a) => {
        const { fee, gst } = computeFees(a);
        expect(Number.isSafeInteger(fee) && Number.isSafeInteger(gst)).toBe(true);
        expect(fee).toBeGreaterThanOrEqual(0);
        expect(gst).toBeGreaterThanOrEqual(0);
        expect(fee + gst).toBeLessThanOrEqual(a);
        const next = computeFees(a + 1);
        expect(next.fee).toBeGreaterThanOrEqual(fee);
      }),
      { numRuns: 500 },
    );
  });

  it('the error against the exact 2 % is at most half a paisa, and the net payout is gross minus both', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000_000 }), (a) => {
        const { fee, gst } = computeFees(a);
        expect(Math.abs(fee * 100 - a * 2)).toBeLessThanOrEqual(50); // |fee - A x 0.02| <= 0.5
        expect(Math.abs(gst * 100 - fee * 18)).toBeLessThanOrEqual(50);
        expect(a - fee - gst).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 500 },
    );
  });
});
