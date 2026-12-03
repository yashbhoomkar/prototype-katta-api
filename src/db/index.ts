import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';

export type Database = NodePgDatabase;

export interface DbConnection {
  db: Database;
  pool: pg.Pool;
  ping: () => Promise<boolean>;
  close: () => Promise<void>;
}

// One pool for the whole process. Models receive `db` and run their queries through it.
export function connectDb(url: string, max: number, onIdleError?: (err: Error) => void): DbConnection {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // A stuck query fails instead of hanging (so /ready answers 503 quickly).
    query_timeout: 5_000,
    // Supabase requires TLS; local and CI Postgres do not offer it.
    ssl: /supabase\.(co|com)/.test(url) ? { rejectUnauthorized: false } : undefined,
  });
  // An idle connection the server dropped (restart, pooler timeout) emits 'error'. The pool discards
  // it and opens a new one on demand; without a listener Node would crash the process instead.
  pool.on('error', (err) => onIdleError?.(err));
  const db = drizzle(pool, { casing: 'snake_case' });
  return {
    db,
    pool,
    ping: async () => {
      try {
        await db.execute(sql`select 1`);
        return true;
      } catch {
        return false;
      }
    },
    close: () => pool.end(),
  };
}
