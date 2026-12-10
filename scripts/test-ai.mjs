// Runs the Python tests for ai/ portably (python on Windows, python3 elsewhere); skips if no tests yet.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

const hasTests =
  existsSync('ai/tests') && readdirSync('ai/tests').some((f) => f.startsWith('test_'));
if (!hasTests) {
  console.log('ai: no tests yet');
  process.exit(0);
}
const py = process.platform === 'win32' ? 'python' : 'python3';
const r = spawnSync(py, ['-m', 'pytest', '-q', '--cov=.', '--cov-config=.coveragerc'], {
  cwd: 'ai',
  stdio: 'inherit',
});
process.exit(r.status ?? 1);
