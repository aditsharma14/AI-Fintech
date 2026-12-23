// Playwright config for the public demo build (F6): serves frontend/dist-demo under /AI-Fintech/ and drives it in a real browser.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  // The visual test needs the pinned Linux image, so it only runs when e2e/run-visual.sh sets VISUAL=1.
  testMatch: process.env.VISUAL ? 'visual.demo.js' : '*.demo.js',
  testIgnore: process.env.VISUAL ? [] : ['visual.demo.js'],
  snapshotPathTemplate: '{testDir}/visual-baselines/{arg}{ext}',
  timeout: 60000,
  workers: 1,
  reporter: [['list']],
  expect: { timeout: 10000 },
  use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure' },
  webServer: {
    command: 'npx vite preview --outDir dist-demo --base /AI-Fintech/ --port 4173 --strictPort',
    cwd: '../frontend',
    url: 'http://localhost:4173/AI-Fintech/',
    reuseExistingServer: false,
    timeout: 60000,
  },
});
