// Every source file that writes money state is listed in docs/money-state-paths.md, so a new writer cannot appear unreviewed.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const WRITES = /\b(transition\(|ledgerService\.post\(|ledger\.post\(|refundRepo\.settle\()/;

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(`${dir}${e.name}/`)
      : e.name.endsWith('.js')
        ? [`${dir}${e.name}`]
        : [],
  );
}

describe('money state writers', () => {
  const doc = readFileSync(new URL('docs/money-state-paths.md', root), 'utf8');
  const listed = new Set([...doc.matchAll(/^\| `(backend\/src\/[^`]+)`/gm)].map((m) => m[1]));
  // The ledger and the state machine are the primitives the writers call, not writers themselves.
  const primitives = new Set([
    'backend/src/services/ledgerService.js',
    'backend/src/services/paymentStateMachine.js',
  ]);

  it('lists exactly the files that call transition, post to the ledger or settle a refund', () => {
    const found = sources('backend/src/')
      .filter((f) => !primitives.has(f))
      .filter((f) => WRITES.test(readFileSync(new URL(f, root), 'utf8')));
    // Webhook, poller and resolver reach money only through the listed writers; they must not call the primitives themselves.
    const entry = [
      ...sources('backend/src/services/webhook/'),
      'backend/src/services/webhookService.js',
      'backend/src/workers/paymentPoller.js',
      'backend/src/workers/refundResolver.js',
    ];
    expect(found.filter((f) => entry.includes(f))).toEqual([]);
    expect([...new Set(found)].sort()).toEqual([...listed].sort());
  });
});
