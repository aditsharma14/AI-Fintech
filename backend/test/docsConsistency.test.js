// The docs cannot drift from the code: the state table, the decision index, the example postings, cited paths and the limitation entries are all checked here.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { TRANSITIONS } from '../src/services/paymentStateMachine.js';
import { computeFees } from '../src/lib/fees.js';

const root = resolve(import.meta.dirname, '..', '..');
const read = (/** @type {string} */ f) => readFileSync(join(root, f), 'utf8');

/** @param {string} dir @returns {string[]} */
function markdownIn(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : markdownIn(p);
    return e.name.endsWith('.md') ? [p] : [];
  });
}
const DOCS = ['README.md', 'ai/README.md', ...markdownIn('docs')];

describe('docs/state-machine.md matches the transition table', () => {
  it('lists exactly the legal next states of every status', () => {
    const rows = read('docs/state-machine.md')
      .split('\n')
      .filter((l) =>
        /^\|\s*(created|pending|captured|partially_refunded|failed|expired|refunded)\s*\|/.test(l),
      )
      .map((l) => l.split('|').map((c) => c.trim()));
    const documented = Object.fromEntries(
      rows.map(([, from, next]) => [
        from,
        [...next.replace(/\(.*?\)/g, '').matchAll(/[a-z_]+/g)]
          .map((m) => m[0])
          .filter((w) => w !== 'terminal')
          .sort(),
      ]),
    );
    const actual = Object.fromEntries(
      Object.entries(TRANSITIONS).map(([from, to]) => [from, [...to].sort()]),
    );
    expect(documented).toEqual(actual);
  });
});

describe('docs/decisions-index.md', () => {
  const headings = [...read('docs/decisions.md').matchAll(/^## (D\d+)[.:] (.+)$/gm)].map((m) => ({
    id: m[1],
    title: m[2],
  }));

  it('is numbered without gaps or repeats', () => {
    expect(headings.map((h) => h.id)).toEqual(headings.map((_, i) => `D${i + 1}`));
  });

  it('lists every decision with its title, and nothing else', () => {
    const rows = [
      ...read('docs/decisions-index.md').matchAll(/^\|\s*(D\d+)\s*\|\s*(.+?)\s*\|\s*$/gm),
    ].map((m) => ({ id: m[1], title: m[2] }));
    expect(rows).toEqual(headings);
  });
});

describe('docs/money-flows.md worked examples use the real fee rule', () => {
  it('shows the fee and GST that computeFees gives for the documented amounts', () => {
    const text = read('docs/money-flows.md');
    for (const amount of [100000, 49900]) {
      const { fee, gst } = computeFees(amount);
      expect(text, `example for ${amount}`).toContain(`A = ${amount}, F = ${fee}, G = ${gst}`);
    }
  });
});

describe('cited code exists', () => {
  const CITE =
    /`((?:backend|frontend|ai|e2e|scripts|mockgw|docs|\.github)\/[\w./-]*\w\.\w+)(?::(\d+))?`/g;

  it.each(DOCS)(
    '%s: every backticked repository path exists, and cited line numbers are in range',
    (doc) => {
      const missing = [];
      for (const m of read(doc).matchAll(CITE)) {
        // A path may be written from the repository root or from the folder of the document or of the package it talks about.
        const abs =
          [
            root,
            join(root, doc, '..'),
            join(root, 'backend'),
            join(root, 'ai'),
            join(root, 'frontend'),
          ]
            .map((base) => join(base, m[1]))
            .find((candidate) => existsSync(candidate)) ?? join(root, m[1]);
        if (!existsSync(abs)) {
          missing.push(`${m[1]} does not exist`);
          continue;
        }
        if (m[2] && statSync(abs).isFile()) {
          const lines = readFileSync(abs, 'utf8').split('\n').length;
          if (Number(m[2]) > lines)
            missing.push(`${m[1]}:${m[2]} is past the end (${lines} lines)`);
        }
      }
      expect(missing, relative(root, join(root, doc))).toEqual([]);
    },
  );
});

describe('docs/known-limitations.md', () => {
  const text = read('docs/known-limitations.md');
  const entries = text.split(/^## /m).slice(1);

  it('has entries', () => expect(entries.length).toBeGreaterThanOrEqual(10));

  it.each(entries.map((e) => [e.split('\n')[0], e]))(
    '%s states a reason, a risk and a workaround',
    (_title, body) => {
      expect(body).toMatch(/\*\*Reason:\*\* \S/);
      expect(body).toMatch(/\*\*Risk:\*\* \S/);
      expect(body).toMatch(/\*\*Workaround:\*\* \S/);
    },
  );

  it('is what the README points founders to', () => {
    expect(read('README.md')).toContain('docs/known-limitations.md');
  });
});
