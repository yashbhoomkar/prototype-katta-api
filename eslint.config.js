import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'migrations/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: { globals: globals.node },
    rules: {
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // Layer rule: controllers and routes never import the database driver directly; go through models.
      'no-restricted-imports': ['error', { patterns: [] }],
    },
  },
  {
    files: ['src/controllers/**', 'src/routes/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'pg', message: 'Query through a model in src/models.' }],
          patterns: [{ group: ['drizzle-orm*'], message: 'Query through a model in src/models.' }],
        },
      ],
    },
  },
  {
    files: ['src/db/migrate.ts', 'src/db/seed.ts', 'src/db/feedbackReport.ts', 'src/content/cli.ts', 'tests/**'],
    rules: { 'no-console': 'off' },
  },
);
