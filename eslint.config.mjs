import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '.*',
      '.*/**',
      'durable_mvp/dist/**',
      'node_modules/**',
      'desktop/**',
      'verification/durable-step0/**',
      'artifacts/**',
      'build/**',
      'dist/**',
      'experiments/**',
    ],
  },
  {
    files: [
      'durable_mvp/**/*.ts',
      'scripts/**/*.ts',
      'tests/**/*.ts',
      'verification/durable-mvp/**/*.ts',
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
    files: ['durable_mvp/*.ts'],
    ignores: ['durable_mvp/personal-store.ts', 'durable_mvp/server.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:sqlite',
              message:
                'Direct node:sqlite imports are restricted to personal-store.ts and server.ts. Fix: route business SQLite access through durable_mvp/personal-store.ts.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['durable_mvp/web/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/https?:\\/\\//i]',
          message:
            'External http(s):// URLs are forbidden in frontend code. Fix: bundle or vendor assets locally instead of referencing external URLs.',
        },
        {
          selector: 'TemplateElement[value.raw=/https?:\\/\\//i]',
          message:
            'External http(s):// URLs are forbidden in frontend code. Fix: bundle or vendor assets locally instead of referencing external URLs.',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message:
                'Node built-in modules are forbidden in browser code. Fix: remove node:* imports from durable_mvp/web/.',
            },
          ],
        },
      ],
    },
  },
];
