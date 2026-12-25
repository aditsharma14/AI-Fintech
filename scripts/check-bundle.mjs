// CI bundle budget (F4): gzip size of the entry script, of every lazy page chunk, and of all JS together. Usage: node
// scripts/check-bundle.mjs frontend/dist
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const KB = 1024;
// Measured on 2026-12-10 (entry 128.3, biggest lazy chunk 2.8, all JS 143.1 kB gzip) plus room for ordinary growth.
// Raising a budget is a decision: say why in the commit and in docs/decisions.md.
const BUDGET = { entry: 145 * KB, page: 10 * KB, total: 165 * KB, css: 8 * KB };

const dir = process.argv[2] ?? 'frontend/dist';
const html = readFileSync(join(dir, 'index.html'), 'utf8');
const entry = /src="\/assets\/(index-[^"]+\.js)"/.exec(html)?.[1];
if (!entry) {
  console.error('could not find the entry script in index.html');
  process.exit(1);
}
const files = readdirSync(join(dir, 'assets'));
const gz = (f) => gzipSync(readFileSync(join(dir, 'assets', f))).length;
const js = files.filter((f) => f.endsWith('.js'));
const css = files.filter((f) => f.endsWith('.css'));
const sizes = Object.fromEntries(js.map((f) => [f, gz(f)]));
const lazy = js.filter((f) => f !== entry);
const total = Object.values(sizes).reduce((a, b) => a + b, 0);
const cssTotal = css.reduce((a, f) => a + gz(f), 0);
const biggest = lazy.reduce((m, f) => (sizes[f] > (sizes[m] ?? 0) ? f : m), lazy[0]);

const kb = (n) => `${(n / KB).toFixed(1)} kB`;
console.log(
  `entry ${kb(sizes[entry])}/${kb(BUDGET.entry)}, biggest lazy chunk ${kb(sizes[biggest] ?? 0)}/${kb(BUDGET.page)} (${biggest}), all js ${kb(total)}/${kb(BUDGET.total)}, css ${kb(cssTotal)}/${kb(BUDGET.css)}, ${lazy.length} lazy chunks`,
);
const problems = [];
if (sizes[entry] > BUDGET.entry) problems.push('entry script over budget');
for (const f of lazy)
  if (sizes[f] > BUDGET.page) problems.push(`${f} (${kb(sizes[f])}) over the per-chunk budget`);
if (total > BUDGET.total) problems.push('total JS over budget');
if (cssTotal > BUDGET.css) problems.push('CSS over budget');
if (lazy.length < 8)
  problems.push(`only ${lazy.length} lazy chunks: route-level code splitting looks broken`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
