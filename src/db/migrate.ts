import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadEnv } from '../config/env.js';
import { connectDb } from './index.js';

// Applies the SQL files in migrations/ that have not run yet. Used by CI and the deploy.
const env = loadEnv();
const conn = connectDb(env.DATABASE_URL, 1);
try {
  await migrate(conn.db, { migrationsFolder: 'migrations' });
  console.log('migrations: up to date');
} finally {
  await conn.close();
}
