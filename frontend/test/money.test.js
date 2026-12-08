// Money helper tests: paise formatting and strict rupee parsing without floats.
import { describe, it, expect } from 'vitest';
import { formatPaise, rupeesToPaise } from '../src/lib/money.js';

describe('money', () => {
  it('formats integer paise', () => {
    expect(formatPaise(123456)).toBe('₹1,234.56');
    expect(formatPaise(5)).toBe('₹0.05');
    expect(formatPaise(100000)).toBe('₹1,000.00');
  });
  it('parses typed rupees to exact paise, avoiding float rounding', () => {
    expect(rupeesToPaise('499')).toBe(49900);
    expect(rupeesToPaise('499.5')).toBe(49950);
    expect(rupeesToPaise('0.07')).toBe(7);
    expect(rupeesToPaise('19.99')).toBe(1999); // 19.99 * 100 is 1998.9999999999998 in floats
  });
  it('rejects junk, zero, negatives and extra decimals', () => {
    for (const bad of ['', 'abc', '0', '0.00', '-5', '1.234', '1,000', '1e3', '12.'])
      expect(rupeesToPaise(bad)).toBeNull();
  });
});
