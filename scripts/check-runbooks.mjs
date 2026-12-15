// Fails when a Prometheus alert in docker/*.yml has no `runbook` annotation, or the annotation points at a file
// (or a `#heading` inside it) that does not exist.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const defaultRoot = resolve(import.meta.dirname, '..');
const slug = (/** @type {string} */ h) =>
  h
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

/** @param {string} doc @param {string} anchor */
function hasAnchor(doc, anchor) {
  if (doc.includes(`<a id="${anchor}"></a>`)) return true;
  return doc
    .split('\n')
    .filter((l) => /^#+ /.test(l))
    .some((h) => slug(h.replace(/^#+ /, '')) === anchor);
}

/** @param {string} [root] @returns {string[]} */
export function runbookProblems(root = defaultRoot) {
  const out = [];
  const dir = join(root, 'docker');
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n) && !/\.test\./.test(n))) {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const block of text.split(/^\s+- alert: /m).slice(1)) {
      const name = block.split('\n')[0].trim();
      const link = /runbook:\s*['"]?([^'"\s}]+)/.exec(block)?.[1];
      if (!link) {
        out.push(`${f}: ${name} has no runbook annotation`);
        continue;
      }
      const [path, anchor] = link.split('#');
      const file = join(root, path);
      if (!existsSync(file)) {
        out.push(`${f}: ${name} points at ${path}, which does not exist`);
      } else if (anchor && !hasAnchor(readFileSync(file, 'utf8'), anchor)) {
        out.push(`${f}: ${name} points at #${anchor}, which is not a heading in ${path}`);
      }
    }
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const problems = runbookProblems();
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log('every alert has a runbook');
}
