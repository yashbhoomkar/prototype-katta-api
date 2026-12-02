import { pino } from 'pino';
import { loadEnv } from '../src/config/env.js';
import type { DbConnection } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// An app wired to a stand-in database, for tests that do not need Postgres.
export function testApp(overrides: { dbUp?: boolean; env?: Record<string, string> } = {}) {
  const env = loadEnv({
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    ...overrides.env,
  });
  const db = {
    db: {},
    ping: async () => overrides.dbUp ?? true,
    close: async () => undefined,
  } as unknown as DbConnection;
  return createApp({ env, db, logger: pino({ level: 'silent' }) });
}
