// Vitest config: one shared in-memory Mongo replica set for all test files.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/globalSetup.js'],
    setupFiles: ['./test/helpers/contractSetup.js'],
    testTimeout: 30000,
    hookTimeout: 60000,
    env: { NODE_ENV: 'test' },
  },
});
