// docs/gateway-event-matrix.md says what test/helpers/eventMatrix.js says, row for row; reads docs/, so it is left out of the Stryker sandbox (audit round 4, item 3).
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { CELLS } from './helpers/eventMatrix.js';

describe('the table is written out', () => {
  it('is written out in docs/gateway-event-matrix.md, row for row', () => {
    const file = new URL('../../docs/gateway-event-matrix.md', import.meta.url);
    expect(existsSync(file)).toBe(true);
    const doc = readFileSync(file, 'utf8');
    for (const c of CELLS) {
      const row = doc.split('\n').find((l) => l.startsWith(`| \`${c.key}\``));
      expect(row, `no row for ${c.key}`).toBeTruthy();
      expect(row).toContain(c.booked);
      expect(row).toContain(c.sees);
      expect(row).toContain(c.expect);
    }
  });
});
