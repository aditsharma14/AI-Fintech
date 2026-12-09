// Runs one vitest file N times in a row and reports every run that did not pass (flake hunting, B1).
import { spawnSync } from 'node:child_process';

const [dir, file, times = '20'] = process.argv.slice(2);
if (!dir || !file) {
  console.error('usage: node scripts/repeat-test.mjs <backend|frontend> <test file> [times]');
  process.exit(2);
}
const n = Number(times);
let failed = 0;
for (let i = 1; i <= n; i++) {
  const r = spawnSync('npx', ['vitest', 'run', '--reporter=dot', file], {
    cwd: dir,
    encoding: 'utf8',
    shell: true,
  });
  const out = `${r.stdout}${r.stderr}`;
  const suiteError = /failed to find the current suite|reading 'config'/.test(out);
  if (r.status !== 0) {
    failed += 1;
    console.log(
      `run ${i}: FAILED${suiteError ? ' (suite error)' : ''}\n${out.split('\n').slice(0, 15).join('\n')}`,
    );
  }
}
console.log(`${file}: ${n - failed}/${n} runs passed`);
process.exit(failed === 0 ? 0 : 1);
