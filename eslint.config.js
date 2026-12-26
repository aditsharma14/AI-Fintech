// Shared ESLint flat config; zero warnings allowed (CI runs with --max-warnings 0).
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import importPlugin from 'eslint-plugin-import';

// Size limits (readable code): a file under 300 lines, a function under 40, a line under 140 characters. Generated files and declared data
// (the OpenAPI operations table) are exempt. LONG_FUNCTIONS lists any function still over the limit (file -> its longest
// allowed length); it is empty now, and an entry may only be removed or lowered, never added or raised.
const SIZE = { skipBlankLines: true, skipComments: true };
/** @type {Record<string, number>} the longest function each file is still allowed (lines without blanks and comments) */
const LONG_FUNCTIONS = {};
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
