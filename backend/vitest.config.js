// Vitest config: one shared in-memory Mongo replica set for all test files.
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Stryker copies the project into .stryker-tmp; those copies must never be collected as tests (two vitest instances break the runner).
    exclude: [...configDefaults.exclude, '.stryker-tmp/**'],
    globalSetup: ['./test/globalSetup.js'],
    setupFiles: ['./test/helpers/contractSetup.js'],
    testTimeout: 30000,
    hookTimeout: 60000,
    env: { NODE_ENV: 'test' },
    // Coverage gate (Q2, D58): a ratchet over the logic layers. Raise the floors as tests are added; the targets are 98% lines and 90% branches.
    coverage: {
      provider: 'v8',
      include: ['src/services/**', 'src/lib/**'],
      reporter: ['text-summary', 'json-summary'],
      thresholds: { lines: 94, branches: 82 },
    },
  },
});
