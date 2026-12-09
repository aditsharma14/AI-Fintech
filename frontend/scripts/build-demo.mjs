// Builds the public demo: VITE_DEMO=true, base path for GitHub Pages, MSW worker file, SPA 404 fallback. Usage: node scripts/build-demo.mjs [basePath]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';

const base = process.argv[2] ?? '/AI-Fintech/';
const r = spawnSync('npx', ['vite', 'build', '--base', base, '--outDir', 'dist-demo'], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, VITE_DEMO: 'true' },
});
if (r.status !== 0) process.exit(r.status ?? 1);
copyFileSync('node_modules/msw/lib/mockServiceWorker.js', 'dist-demo/mockServiceWorker.js');
if (existsSync('dist-demo/index.html')) copyFileSync('dist-demo/index.html', 'dist-demo/404.html'); // Pages serves 404.html for deep links, which the SPA then routes
