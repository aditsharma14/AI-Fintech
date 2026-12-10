// Ratchet for the "zero any" goal (Q2): counts explicit `any` in backend source JSDoc and fails if the count grows.
// Lower BASELINE as occurrences are removed; the goal is 0. `ts-ignore` / `ts-nocheck` / `ts-expect-error` are never allowed.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BASELINE = 22;
const roots = ['backend/src', 'backend/mockgw'];
const ANY = /\{any\}|\{any\[\]\}|<any>|\(any\)|: any\b|Record<string, any>|any\[\]/g;
const SUPPRESS = /@ts-(ignore|nocheck|expect-error)/;

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return p.endsWith('.js') ? [p] : [];
  });
}

let anys = 0;
const suppressed = [];
for (const f of roots.flatMap(files)) {
  const text = readFileSync(f, 'utf8');
  anys += (text.match(ANY) ?? []).length;
  if (SUPPRESS.test(text)) suppressed.push(f);
}
console.log(`explicit any in backend source: ${anys} (baseline ${BASELINE}, goal 0)`);
if (suppressed.length) {
  console.error(`type-check suppressions are not allowed: ${suppressed.join(', ')}`);
  process.exit(1);
}
if (anys > BASELINE) {
  console.error('the count of explicit any grew; type the new code instead');
  process.exit(1);
}
