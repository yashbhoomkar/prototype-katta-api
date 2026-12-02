import { describe, expect, it } from 'vitest';
import { connectDb } from '../src/db/index.js';

// Runs only where a real Postgres is available (CI starts one). Skipped locally otherwise.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('database (integration)', () => {
  it('connects and answers a query', async () => {
    const conn = connectDb(url!, 1);
    try {
      expect(await conn.ping()).toBe(true);
    } finally {
      await conn.close();
    }
  });
  it('reports a dead database as not answering instead of throwing', async () => {
    const conn = connectDb('postgresql://nobody:nothing@127.0.0.1:1/none', 1);
    try {
      expect(await conn.ping()).toBe(false);
    } finally {
      await conn.close();
    }
  });
});
