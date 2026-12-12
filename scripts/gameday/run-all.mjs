// Orchestrator for all 6 S4 game-day scenarios; writes structured JSON results and exits non-zero on failure.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as run01 } from './01-kill-mongo-primary.mjs';
import { run as run02 } from './02-gateway-latency-blackhole.mjs';
import { run as run03 } from './03-webhook-flood-dup-ooo.mjs';
import { run as run04 } from './04-ai-service-down.mjs';
import { run as run05 } from './05-outbox-backlog.mjs';
import { run as run06 } from './06-clock-skew-webhooks.mjs';

const runners = [run01, run02, run03, run04, run05, run06];
const results = [];
let failed = 0;

for (const fn of runners) {
  try {
    const res = await fn();
    results.push(res);
    console.log(`PASS ${res.scenario} (${res.durationMs} ms)`);
  } catch (err) {
    failed += 1;
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    results.push({ scenario: fn.name, ok: false, error: message });
    console.error(`FAIL ${fn.name}: ${message}`);
  }
}

const outPath = new URL('../../docs/postmortems/2026-12-game-day-1-results.json', import.meta.url);
mkdirSync(dirname(fileURLToPath(outPath)), { recursive: true });
writeFileSync(
  outPath,
  `${JSON.stringify({ ranAt: new Date().toISOString(), failed, results }, null, 2)}\n`,
);
console.log(`Game day finished: ${results.length - failed}/${results.length} scenarios passed`);
process.exit(failed === 0 ? 0 : 1);
