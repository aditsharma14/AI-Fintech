// Playwright config for the public demo build (F6): serves frontend/dist-demo under /AI-Fintech/ and drives it in a real browser.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.demo.js',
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
