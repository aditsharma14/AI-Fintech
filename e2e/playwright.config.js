// Playwright config for the browser e2e against the running compose stack (web on 8080, mock gateway on 4000).
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.js',
  timeout: 240000,
  retries: 0,
  workers: 1,
  // In CI each failure is also a GitHub annotation, readable through the API when the log storage is not.
  reporter: process.env.CI ? [['list'], ['github']] : [['list']],
  expect: { timeout: 10000 },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  use: {
    actionTimeout: 15000,
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
