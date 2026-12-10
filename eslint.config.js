// Shared ESLint flat config; zero warnings allowed (CI runs with --max-warnings 0).
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import importPlugin from 'eslint-plugin-import';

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
  // React components are mostly markup, so their length limit is looser; the logic limits above still apply.
  {
    files: ['frontend/src/**/*.jsx'],
    rules: {
      'max-lines-per-function': ['error', { max: 150, skipBlankLines: true, skipComments: true }],
    },
  },
  // describe() callbacks are containers for many independent cases, not functions with logic.
  {
    files: ['**/test/**', 'e2e/**', '**/*.test.{js,jsx}', '**/*.spec.js'],
    rules: { 'max-lines-per-function': 'off' },
  },
];
