// CI and container supply-chain policy as tests: every job has a timeout, every action is pinned by SHA, dependencies and code are scanned, containers run least-privilege (D81).
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowProblems } from '../../scripts/check-workflows.mjs';

/** @param {Record<string, string>} files */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const SHA = 'a'.repeat(40);
const GOOD = `name: x\non: push\npermissions:\n  contents: read\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - uses: actions/checkout@${SHA} # v5\n`;
const SUPPORT = {
  '.github/dependabot.yml': `version: 2\nupdates:\n${[
    ['npm', '/'],
    ['npm', '/backend'],
    ['npm', '/frontend'],
    ['pip', '/ai'],
    ['github-actions', '/'],
    ['docker', '/backend'],
    ['docker', '/ai'],
    ['docker', '/frontend'],
  ]
    .map(
      ([e, d]) =>
        `  - package-ecosystem: "${e}"\n    directory: "${d}"\n    schedule: { interval: weekly }\n`,
    )
    .join('')}`,
};

describe('the checker itself', () => {
  it('accepts a compliant workflow', () => {
    expect(
      workflowProblems(repo({ '.github/workflows/a.yml': GOOD }), { requireSupport: false }),
    ).toEqual([]);
  });
  it('flags a job without a timeout, an unpinned action and a missing permissions block', () => {
    const bad = `name: x\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v5\n`;
    const out = workflowProblems(repo({ '.github/workflows/a.yml': bad }), {
      requireSupport: false,
    });
    expect(out.join('\n')).toMatch(/timeout/);
    expect(out.join('\n')).toMatch(/pinned/);
    expect(out.join('\n')).toMatch(/permissions/);
  });
  it('a local action needs no pin, and a job-level permissions block satisfies the rule', () => {
    const ok = `name: x\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    permissions: { contents: read }\n    steps:\n      - uses: ./.github/actions/local\n`;
    expect(
      workflowProblems(repo({ '.github/workflows/a.yml': ok }), { requireSupport: false }),
    ).toEqual([]);
  });
});

describe('this repository', () => {
  it('has no workflow problems', () => {
    expect(workflowProblems(join(import.meta.dirname, '..', '..'))).toEqual([]);
  });
  it('requires the supporting files when asked (dependabot, codeql, image scan)', () => {
    const out = workflowProblems(repo({ '.github/workflows/a.yml': GOOD, ...SUPPORT }));
    expect(out.join('\n')).toMatch(/codeql/i);
    expect(out.join('\n')).toMatch(/image scan|trivy/i);
  });
});
