// Playwright config for the browser e2e against the running compose stack (web on 8080, mock gateway on 4000).
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.js',
  timeout: 240000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  expect: { timeout: 10000 },
  use: {
    actionTimeout: 15000,
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
  },
});
