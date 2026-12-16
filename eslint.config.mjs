import tseslint from 'typescript-eslint';

export default [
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
    files: [
      'src/**/*.ts',
      'src/web/**/*.tsx',
      'scripts/**/*.ts',
      'tests/**/*.ts',
      'vitest.config.ts',
    ],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 2023,
      sourceType: 'module',
    },
    rules: {
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-unreachable': 'error',
      'no-constant-binary-expression': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/adapters/sqlite-store.ts', 'src/runtime/host.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:sqlite',
              message:
                'Direct node:sqlite imports are restricted to src/adapters/sqlite-store.ts and src/runtime/host.ts.',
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
];
