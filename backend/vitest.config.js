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
  },
});
