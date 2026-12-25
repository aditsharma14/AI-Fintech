// Policy check for CI and containers: job timeouts, SHA-pinned actions, least-privilege permissions, scanners present, non-root read-only
// containers.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const defaultRoot = resolve(import.meta.dirname, '..');
const read = (/** @type {string} */ p) => readFileSync(p, 'utf8');

/** The job blocks of a workflow: name and text, from the two-space-indented keys under `jobs:`. @param {string} text */
function jobsOf(text) {
  const at = text.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  const lines = text.slice(at).split('\n').slice(1);
  /** @type {Array<{ name: string, body: string }>} */
  const jobs = [];
  for (const line of lines) {
    const head = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (head) jobs.push({ name: head[1], body: '' });
    else if (line.trim() !== '' && !line.startsWith(' ')) break;
    else if (jobs.length > 0) /** @type {{ body: string }} */ (jobs.at(-1)).body += `${line}\n`;
  }
  return jobs;
}

/** @param {string} file @param {string} text @returns {string[]} */
function workflowFileProblems(file, text) {
  const out = [];
  const jobs = jobsOf(text);
  const topLevelPermissions = /^permissions:/m.test(text);
  for (const job of jobs) {
    if (!/^\s{4}timeout-minutes:\s*\d+/m.test(job.body))
      out.push(`${file}: job "${job.name}" has no timeout-minutes`);
    if (!topLevelPermissions && !/^\s{4}permissions:/m.test(job.body))
      out.push(
        `${file}: job "${job.name}" has no permissions block and the workflow has none at the top`,
      );
  }
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith('./')) continue;
    if (!/@[0-9a-f]{40}$/.test(ref)) out.push(`${file}: ${ref} is not pinned to a commit SHA`);
  }
  return out;
}

const ECOSYSTEMS = [
  ['npm', '/'],
  ['npm', '/backend'],
  ['npm', '/frontend'],
  ['pip', '/ai'],
  ['github-actions', '/'],
  ['docker', '/backend'],
  ['docker', '/ai'],
  ['docker', '/frontend'],
];

/** @param {string} root @returns {string[]} */
function dependabotProblems(root) {
  const file = join(root, '.github', 'dependabot.yml');
  if (!existsSync(file)) return ['.github/dependabot.yml is missing'];
  const text = read(file);
  const have = new Set(
    [
      ...text.matchAll(
        /package-ecosystem:\s*["']?([\w-]+)["']?\s*\n\s*directory:\s*["']?([^"'\s]+)["']?/g,
      ),
    ].map((m) => `${m[1]} ${m[2]}`),
  );
  return ECOSYSTEMS.filter(([e, d]) => !have.has(`${e} ${d}`)).map(
    ([e, d]) => `dependabot does not cover ${e} ${d}`,
  );
}

/** @param {string} root @returns {string[]} */
function scannerProblems(root) {
  const dir = join(root, '.github', 'workflows');
  const all = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => read(join(dir, f)))
        .join('\n')
    : '';
  const out = [];
  if (!/github\/codeql-action\/analyze@/.test(all)) out.push('no CodeQL analysis workflow');
  if (!/aquasecurity\/trivy-action@/.test(all)) out.push('no image scan (trivy) in any workflow');
  return out;
}

/** Compose services that must be read-only with no extra capabilities. @param {string} text @returns {string[]} */
function composeProblems(text) {
  const out = [];
  for (const svc of ['api', 'worker', 'mockgw', 'ai', 'web']) {
    const block =
      new RegExp(`^  ${svc}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:\\n|^[a-z])`, 'm').exec(text)?.[1] ??
      '';
    if (!/^\s{4}read_only:\s*true/m.test(block))
      out.push(`compose service ${svc} is not read_only`);
    if (!/cap_drop:/.test(block)) out.push(`compose service ${svc} does not drop capabilities`);
    if (!/no-new-privileges/.test(block))
      out.push(`compose service ${svc} lacks no-new-privileges`);
  }
  return out;
}

/** Dockerfiles must switch to a non-root user; the app services in compose must be hardened. @param {string} root @returns {string[]} */
function containerProblems(root) {
  const out = [];
  for (const d of ['backend', 'ai', 'frontend']) {
    const f = join(root, d, 'Dockerfile');
    if (existsSync(f) && !/^USER\s+(?!root\b)\S+/m.test(read(f)))
      out.push(`${d}/Dockerfile does not run as a non-root USER`);
  }
  const compose = join(root, 'docker-compose.yml');
  if (existsSync(compose)) out.push(...composeProblems(read(compose)));
  return out;
}

/** @param {string} [root] @param {{ requireSupport?: boolean }} [opts] @returns {string[]} */
export function workflowProblems(root = defaultRoot, opts = {}) {
  const dir = join(root, '.github', 'workflows');
  const out = [];
  if (existsSync(dir))
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)))
      out.push(...workflowFileProblems(f, read(join(dir, f))));
  if (opts.requireSupport !== false) {
    out.push(...dependabotProblems(root), ...scannerProblems(root));
    if (
      existsSync(join(root, 'docker-compose.yml')) ||
      existsSync(join(root, 'backend', 'Dockerfile'))
    )
      out.push(...containerProblems(root));
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const problems = workflowProblems();
  for (const p of problems) console.error(`POLICY: ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log('workflow and container policy ok');
}
