// Fails when a relative markdown link in README.md or docs/*.md points at a file that does not exist
// or at a line past the end of the file (#L12 / #L12-L20). External links are not fetched.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
/** @param {string} dir @returns {string[]} every markdown file under dir, as repo-relative paths */
const markdownUnder = (dir) =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? markdownUnder(`${dir}/${e.name}`)
      : e.name.endsWith('.md')
        ? [`${dir}/${e.name}`]
        : [],
  );
const files = ['README.md', 'ai/README.md', ...markdownUnder('docs')];
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;

/** @param {string} file @param {string} text @param {string} [base] @returns {string[]} */
export function problemsIn(file, text, base = root) {
  const out = [];
  for (const m of text.matchAll(LINK)) {
    const [, target] = m;
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const [path, frag = ''] = target.split('#');
    const abs = resolve(base, dirname(file), decodeURIComponent(path));
    if (!existsSync(abs)) {
      out.push(`${file}: missing ${target}`);
      continue;
    }
    const range = /^L(\d+)(?:-L(\d+))?$/.exec(frag);
    if (range && statSync(abs).isFile()) {
      const lines = readFileSync(abs, 'utf8').split('\n').length;
      if (Math.max(Number(range[1]), Number(range[2] ?? 0)) > lines)
        out.push(`${file}: ${target} is past the end (${lines} lines)`);
    }
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const problems = files.flatMap((f) => problemsIn(f, readFileSync(join(root, f), 'utf8')));
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`doc links ok (${files.length} files)`);
}
