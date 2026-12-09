// en-IN formatting: money with lakh grouping and correct signs, dates in IST regardless of the machine's timezone.
import { describe, it, expect } from 'vitest';
import { formatPaise } from '../src/lib/money.js';
import { formatDateTime, formatDate } from '../src/lib/format.js';

describe('formatPaise', () => {
  it.each([
    [0, '₹0.00'],
    [5, '₹0.05'],
    [123456, '₹1,234.56'],
    [12345678, '₹1,23,456.78'],
    [1000000000, '₹1,00,00,000.00'],
  ])('%i -> %s', (paise, text) => expect(formatPaise(paise)).toBe(text));

  it.each([
    [-5, '-₹0.05'],
    [-123456, '-₹1,234.56'],
    [-100, '-₹1.00'],
  ])('negative amounts (refund and chargeback lines) keep the sign: %i -> %s', (paise, text) =>
    expect(formatPaise(paise)).toBe(text),
  );
});

describe('dates', () => {
  it('formats an instant in Indian Standard Time with an en-IN pattern', () => {
    // 2026-12-01T20:30:00Z is 02:00 the next morning in IST.
    expect(formatDateTime('2026-12-01T20:30:00.000Z')).toBe('2 Dec 2026, 2:00 am');
    expect(formatDate('2026-12-01T20:30:00.000Z')).toBe('2 Dec 2026');
  });
  it('shows a dash for a missing or invalid value instead of "Invalid Date"', () => {
    expect(formatDateTime(null)).toBe('-');
    expect(formatDateTime('nonsense')).toBe('-');
  });
});
