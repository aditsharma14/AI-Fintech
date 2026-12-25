// Shared ESLint flat config; zero warnings allowed (CI runs with --max-warnings 0).
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import importPlugin from 'eslint-plugin-import';

// Size limits (readable code): a file under 300 lines, a function under 40, a line under 140 characters. Generated files and declared data
// (the OpenAPI operations table) are exempt. The functions listed in LONG_FUNCTIONS are over the limit today: each file may not grow past its
// current longest function, and the list only shrinks.
const SIZE = { skipBlankLines: true, skipComments: true };
/** @type {Record<string, number>} the longest function each file is still allowed (lines without blanks and comments) */
const LONG_FUNCTIONS = {
  'backend/src/app.js': 49,
  'backend/src/lib/aiClient.js': 45,
  'backend/src/lib/razorpay.js': 58,
  'backend/src/routes/auth.js': 56,
  'backend/src/routes/evidencePacks.js': 47,
  'backend/src/routes/investigations.js': 41,
  'backend/src/routes/merchantWebhooks.js': 48,
  'backend/src/routes/orders.js': 46,
  'backend/src/routes/team.js': 48,
  'frontend/src/components/Layout.jsx': 77,
  'frontend/src/components/RefundForm.jsx': 62,
  'frontend/src/components/SessionEnded.jsx': 49,
  'frontend/src/components/kit/Overlay.jsx': 62,
  'frontend/src/components/kit/Table.jsx': 49,
  'frontend/src/pages/AccessPages.jsx': 57,
  'frontend/src/pages/ApiKeysPage.jsx': 151,
  'frontend/src/pages/AuditLogPage.jsx': 60,
  'frontend/src/pages/AuthPages.jsx': 45,
  'frontend/src/pages/CopilotPage.jsx': 66,
  'frontend/src/pages/DeliveriesPage.jsx': 91,
  'frontend/src/pages/DisputesPage.jsx': 66,
  'frontend/src/pages/InvestigationsPage.jsx': 55,
  'frontend/src/pages/LedgerPage.jsx': 48,
  'frontend/src/pages/OrdersPage.jsx': 60,
  'frontend/src/pages/PaymentDetailPage.jsx': 43,
  'frontend/src/pages/PaymentsPage.jsx': 108,
  'frontend/src/pages/ReconciliationPage.jsx': 79,
  'frontend/src/pages/TeamPage.jsx': 78,
  'frontend/src/pages/TestCheckoutPage.jsx': 54,
  'scripts/gameday/01-kill-mongo-primary.mjs': 54,
  'scripts/gameday/02-gateway-latency-blackhole.mjs': 47,
  'scripts/gameday/03-webhook-flood-dup-ooo.mjs': 41,
  'scripts/gameday/04-ai-service-down.mjs': 44,
  'scripts/gameday/05-outbox-backlog.mjs': 54,
  'scripts/gameday/lib/harness.mjs': 56,
  'scripts/smoke.mjs': 60,
};
const SIZED = ['backend/src/**/*.js', 'frontend/src/**/*.{js,jsx}', 'scripts/**/*.mjs'];
const sizeLimits = [
  {
    files: SIZED,
    ignores: ['**/*.generated.*'],
    rules: {
      'max-len': [
        'error',
        {
          code: 140,
          ignoreUrls: true,
          ignoreStrings: true,
          ignoreTemplateLiterals: true,
          ignoreRegExpLiterals: true,
        },
      ],
      'max-lines': ['error', { max: 300, ...SIZE }],
      'max-lines-per-function': ['error', { max: 40, ...SIZE }],
    },
  },
  { files: ['backend/src/openapi/spec.js'], rules: { 'max-lines': 'off' } },
  ...Object.entries(LONG_FUNCTIONS).map(([file, max]) => ({
    files: [file],
    rules: { 'max-lines-per-function': ['error', { max, ...SIZE }] },
  })),
];

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-demo/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/coverage/**',
      '.mongo/**',
      '**/.stryker-tmp/**',
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      eqeqeq: 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: ['frontend/**/*.{js,jsx}'],
    plugins: { react, 'react-hooks': reactHooks },
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser },
    },
    rules: {
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  // No import cycles anywhere (a cycle is a design smell and a source of load-order bugs).
  {
    files: ['**/*.{js,jsx,mjs}'],
    plugins: { import: importPlugin },
    rules: { 'import/no-cycle': 'error' },
  },
  // Quality gates (Q2, D58): logic stays small. Complexity, nesting and parameter count apply everywhere.
  {
    files: ['**/*.{js,jsx,mjs}'],
    rules: {
      complexity: ['error', 10],
      'max-depth': ['error', 3],
      'max-params': ['error', 4],
      'max-lines-per-function': ['error', { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  ...sizeLimits,
  // describe() callbacks are containers for many independent cases, not functions with logic.
  {
    files: ['**/test/**', 'e2e/**', '**/*.test.{js,jsx}', '**/*.spec.js'],
    rules: { 'max-lines-per-function': 'off' },
  },
];
