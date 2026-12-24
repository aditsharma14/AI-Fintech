// The sweep of states that wait for a person (audit round 2, item 10): docs/held-states.md names who ends each one, and these checks keep it true.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { ReconException } from '../src/models/reconException.js';
import { OUTCOMES } from '../src/services/exceptionResolutionService.js';

const root = new URL('../../', import.meta.url);
const doc = () => readFileSync(new URL('docs/held-states.md', root), 'utf8');
describe('docs/held-states.md', () => {
  it('names a test file that exists for every state', () => {
    const files = new Set(
      readdirSync(new URL('backend/test/', root))
        .concat(readdirSync(new URL('e2e/', root)))
        .concat(readdirSync(new URL('frontend/test/', root))),
    );
    const rows = doc()
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| State') && !l.startsWith('| ---'));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const row of rows) {
      const cells = row.split('|').map((c) => c.trim());
      const named = [...cells[cells.length - 2].matchAll(/`([\w.-]+\.(?:js|jsx))`/g)].map(
        (m) => m[1],
      );
      expect(named.length, row).toBeGreaterThan(0);
      for (const f of named) expect(files.has(f), `${f} (${cells[1]})`).toBe(true);
    }
  });

  it('has a row for every reconciliation reason', () => {
    const reasons = /** @type {string[]} */ (
      /** @type {any} */ (ReconException.schema.path('reason')).enumValues
    );
    for (const r of reasons) expect(doc(), r).toContain(r);
  });

  it('every reason that holds something has an outcome, and those that hold nothing take a note only', () => {
    expect(Object.keys(OUTCOMES).sort()).toEqual([
      'capture_mismatch',
      'refund_after_release',
      'refund_mismatch',
      'refund_repeated',
      'refund_unknown',
    ]);
  });
});
