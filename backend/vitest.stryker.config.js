// Mutation-testing run: the normal config minus the two suites that read files outside backend/ (the frontend demo API and docker/alerts.yml),
// which the Stryker sandbox does not copy. Neither exercises the mutated modules.
import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      exclude: [
        ...configDefaults.exclude,
        '.stryker-tmp/**',
        'test/demoApi.test.js',
        'test/alertRules.test.js',
        'test/docLinks.test.js',
        'test/runbookCheck.test.js',
        'test/deploySmoke.test.js',
        'test/securityReview.test.js', // reads render.yaml, workflows and fixtures outside backend/
        'test/workflowPolicy.test.js', // reads workflows, compose and Dockerfiles outside backend/
        'test/mutationScores.test.js',
        'test/noSecretsInLogs.test.js', // spawns a process that needs the shared Mongo URL
        'test/syntheticLabel.test.js', // scans docs outside backend/
        'test/moneyPaths.test.js', // a guard that reads docs/money-state-paths.md and scans source files by path; it kills no mutants, and every money module stays in the mutate list
        'test/eventMatrixDoc.test.js', // reads docs/gateway-event-matrix.md; the matrix itself (eventMatrix.test.js) still runs against every mutant
        'test/heldStates.test.js', // the same kind of guard: it reads docs/held-states.md and checks that the test files it names exist
        'test/docsConsistency.test.js', // reads docs and the whole repository outside backend/
        'test/concurrency.proof.test.js', // spawns processes
        'test/linearize.test.js',
        'test/payments.model.test.js', // random and slow; Stryker needs deterministic, fast tests
        'test/randomHistories.test.js', // random histories take seconds each; the directed r9 tests carry the mutants
      ],
    },
  }),
);
