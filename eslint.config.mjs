import js from '@eslint/js';
import {defineConfig} from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const TS_FILES = [
  'src/**/*.ts',
  'src/web/**/*.tsx',
  'scripts/**/*.ts',
  'tests/**/*.ts',
  'vitest.config.ts',
];

export default defineConfig([
  {
    ignores: [
      '.*',
      '.*/**',
      'node_modules/**',
      'artifacts/**',
      'build/**',
      'dist/**',
      'src/web/dist/**',
      'experiments/**',
      'taste/**',
    ],
  },
  {
    files: TS_FILES,
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
    rules: {
      // typescript-eslint turns no-unreachable off, but tsc only hints at unreachable code by default.
      'no-unreachable': 'error',
      // Omitting fields with a rest pattern, or naming a required but unused parameter `_x`, is deliberate.
      '@typescript-eslint/no-unused-vars': ['error', {argsIgnorePattern: '^_', ignoreRestSiblings: true}],
    },
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
  },
  {
    files: ['src/**/*.ts'],
    ignores: [
      'src/adapters/sqlite-store.ts',
      'src/adapters/local-calendar.ts',
      'src/adapters/console-store.ts',
      'src/runtime/host.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:sqlite',
              message:
                'Direct node:sqlite imports are restricted to SQLite adapters and src/runtime/host.ts.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: 'Node built-in modules are forbidden in browser code under src/web/.',
            },
          ],
        },
      ],
    },
  },
]);
