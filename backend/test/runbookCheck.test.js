import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runbookProblems } from '../../scripts/check-runbooks.mjs';

/** @param {Record<string, string>} files */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'rb-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
/** @param {string} name @param {string} ann */
const rule = (name, ann) =>
  `groups:\n  - name: g\n    rules:\n      - alert: ${name}\n        expr: up == 0\n        annotations: { ${ann} }\n`;

describe('runbook completeness check', () => {
  it('passes when the file, and the heading for an anchor, exist', () => {
    const dir = repo({
      'docker/a.yml':
        rule('A', "runbook: 'docs/runbooks/A.md'") +
        rule('B', "runbook: 'docs/runbook.md#stuck-refunds'").split('rules:\n')[1],
      'docs/runbooks/A.md': '# A',
      'docs/runbook.md': '## Stuck refunds\n',
    });
    expect(runbookProblems(dir)).toEqual([]);
  });
  it('flags an alert with no runbook annotation, a missing file and a missing anchor', () => {
    const dir = repo({
      'docker/a.yml':
        rule('NoAnnotation', "summary: 'x'") +
        rule('MissingFile', "runbook: 'docs/runbooks/Nope.md'").split('rules:\n')[1] +
        rule('BadAnchor', "runbook: 'docs/runbook.md#gone'").split('rules:\n')[1],
      'docs/runbook.md': '## Present\n',
    });
    const out = runbookProblems(dir);
    expect(out).toHaveLength(3);
    expect(out.join('\n')).toMatch(/NoAnnotation.*no runbook/);
    expect(out.join('\n')).toMatch(/MissingFile.*Nope\.md/);
    expect(out.join('\n')).toMatch(/BadAnchor.*#gone/);
  });
  it('accepts an explicit anchor, and rejects a heading whose slug differs', () => {
    const dir = repo({
      'docker/a.yml':
        rule('A', "runbook: 'docs/r.md#custom'") +
        rule('B', "runbook: 'docs/r.md#stuck-refunds'").split('rules:\n')[1],
      'docs/r.md': '<a id="custom"></a>\n## Stuck refunds (`x`)\n',
    });
    const out = runbookProblems(dir);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('B points at #stuck-refunds');
  });
  it('holds for this repository', () => {
    expect(runbookProblems()).toEqual([]);
  });
});
