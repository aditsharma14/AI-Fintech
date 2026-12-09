// Alert rules: every runbook alert has a rule, every rule is in the runbook, and every metric a rule uses is one the API exposes.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (/** @type {string} */ p) => readFileSync(new URL(p, root), 'utf8');
const rules = read('docker/alerts.yml');
const runbook = read('docs/runbook.md');
const metricsSource =
  read('backend/src/lib/metrics.js') +
  read('backend/src/services/metricsService.js') +
  read('ai/app.py'); // the AI service exposes its own metrics

const exprs = [...rules.matchAll(/^\s+expr: (.+)$/gm)].map((m) => m[1]);
const alerts = [...rules.matchAll(/^\s+- alert: (\w+)$/gm)].map((m) => m[1]);
const words = (/** @type {string} */ s) => s.toLowerCase().replace(/[^a-z]/g, '');

describe('docker/alerts.yml', () => {
  it('has one expression and a duration for every alert', () => {
    expect(alerts.length).toBeGreaterThanOrEqual(11);
    expect(exprs).toHaveLength(alerts.length);
    expect([...rules.matchAll(/^\s+for: \S+$/gm)]).toHaveLength(alerts.length);
  });

  it('uses only metrics the API or the AI service exposes', () => {
    const used = new Set(exprs.flatMap((e) => e.match(/aegis_[a-z_]+/g) ?? []));
    for (const name of used) {
      const base = name.replace(/_(bucket|sum|count)$/, '');
      expect(metricsSource, `${name} is not exposed`).toContain(base);
    }
  });

  it('has a runbook row for every alert and a rule for every runbook row', () => {
    const rows = [...runbook.matchAll(/^\| ([^|]+?) +\| `/gm)]
      .map((m) => m[1])
      .filter((r) => r !== 'Alert');
    expect(rows.length).toBe(alerts.length);
    expect(new Set(rows.map(words))).toEqual(new Set(alerts.map(words)));
  });

  it('is loaded by the compose Prometheus', () => {
    expect(read('docker/prometheus.yml')).toContain('/etc/prometheus/alerts.yml');
    expect(read('docker-compose.yml')).toContain('./docker/alerts.yml:/etc/prometheus/alerts.yml');
  });
});
