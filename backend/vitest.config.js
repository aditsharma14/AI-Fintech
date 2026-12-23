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
    // Coverage gate (Q2, D58, D82): a ratchet over all of src. Process entry points (server.js, runWorker.js) are proven by
    // spawning them (shutdown.test.js), not by in-process coverage, so they are excluded. Do not lower these numbers.
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/server.js', 'src/workers/runWorker.js'],
      reporter: ['text-summary', 'json-summary', 'text'],
      thresholds: {
        lines: 97,
        branches: 88,
        'src/middleware/**': { lines: 98, branches: 93 },
        'src/routes/**': { lines: 98, branches: 84 },
        'src/repositories/**': { lines: 98, branches: 85 },
        'src/workers/**': { lines: 95, branches: 80 },
        'src/services/**': { lines: 97, branches: 88 },
        'src/lib/**': { lines: 98, branches: 94 },
      },
    },
  },
});
