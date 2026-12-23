// Every paragraph that states a fraud-model number must say the data is synthetic (D83): no figure travels without its caveat.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const FIGURE = /PR-AUC|recall_on_new_attack|catches \d+ ?%/i;

/** @param {string} dir @returns {string[]} */
function markdown(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === 'node_modules' || n === '.git' || n === 'evidence') return [];
    return statSync(p).isDirectory() ? markdown(p) : n.endsWith('.md') ? [p] : [];
  });
}

/** Paragraphs and table rows that state a fraud figure without the word synthetic. @param {string} text @returns {string[]} */
export function unlabelled(text) {
  const blocks = text
    .split(/\n\s*\n/)
    .flatMap((b) => (b.trimStart().startsWith('|') ? b.split('\n') : [b]));
  return blocks
    .filter((b) => FIGURE.test(b) && !/synthetic/i.test(b))
    .map((b) => b.slice(0, 90).replace(/\s+/g, ' '));
}

describe('fraud figures carry the word synthetic', () => {
  it('the checker flags a bare figure and accepts a labelled one', () => {
    expect(unlabelled('XGBoost PR-AUC 0.83 on the holdout.')).toHaveLength(1);
    expect(unlabelled('XGBoost PR-AUC 0.83 on synthetic data.')).toEqual([]);
    expect(unlabelled('| a | PR-AUC 0.8 |\n| b | synthetic |')).toHaveLength(1);
  });

  it('no markdown file in the repository states one without it', () => {
    const files = [
      ...markdown(join(root, 'docs')),
      join(root, 'README.md'),
      join(root, 'ai', 'README.md'),
    ];
    const bad = files.flatMap((f) =>
      unlabelled(readFileSync(f, 'utf8')).map((b) => `${relative(root, f)}: ${b}`),
    );
    expect(bad).toEqual([]);
  });
});
