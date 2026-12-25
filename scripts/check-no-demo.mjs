// CI guard (F6): the normal frontend build must not contain demo code, MSW or the mock service worker. Usage: node
// scripts/check-no-demo.mjs frontend/dist
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'frontend/dist';
const FORBIDDEN = [
  'aegis-demo-build',
  'mockServiceWorker',
  'setupWorker',
  'demo-access-token',
  'aegis.example',
];
const walk = (d) =>
  readdirSync(d).flatMap((n) =>
    statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)],
  );
const hits = [];
for (const file of walk(dir)) {
  if (file.endsWith('.map')) continue;
  const text = readFileSync(file, 'utf8');
  for (const word of FORBIDDEN) if (text.includes(word)) hits.push(`${file}: ${word}`);
}
if (hits.length) {
  console.error('demo code leaked into the normal build:\n' + hits.join('\n'));
  process.exit(1);
}
console.log(`no demo code in ${dir}`);
