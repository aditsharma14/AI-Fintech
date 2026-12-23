// Rule 11 as a test: run sensitive flows with every log level on and prove no secret value reaches stdout or stderr (D79).
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('logs never contain secrets', () => {
  it('passwords, tokens, cookies, API keys, webhook secrets and server keys are absent from all output', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aegis-logs-'));
    const out = path.join(dir, 'secrets.json');
    try {
      const r = spawnSync(process.execPath, ['test/helpers/logLeakChild.mjs'], {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        timeout: 60000,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LOG_LEVEL: 'trace',
          JOB: JSON.stringify({
            url: process.env.TEST_MONGO_URL,
            dbName: `logleak_${Date.now()}`,
            out,
          }),
        },
      });
      expect(r.status, r.stderr).toBe(0);
      const output = `${r.stdout}\n${r.stderr}`;
      const secrets = /** @type {Record<string, string>} */ (JSON.parse(readFileSync(out, 'utf8')));
      // The run must really have logged something, or "absent" proves nothing.
      expect(output).toMatch(/"level":\d+/);
      for (const [name, value] of Object.entries(secrets)) {
        expect(value, `${name} was not captured`).toBeTruthy();
        expect(output.includes(value), `${name} appears in the logs`).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
});
