import { defineConfig } from 'drizzle-kit';

// Table definitions live in src/models; generated SQL goes to migrations/ (committed, reviewed in PRs).
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/models/*Model.ts',
  out: './migrations',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  casing: 'snake_case',
  strict: true,
  verbose: true,
});
