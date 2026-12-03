import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { pino } from 'pino';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Express } from 'express';
import { loadEnv } from '../src/config/env.js';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { seedSampleCourse } from '../src/db/sampleContent.js';
import { latestLessonsQuery } from '../src/models/lessonModel.js';
import { createApp } from '../src/app.js';
import { sha256Hex } from '../src/utils/tokens.js';

// Runs against a throwaway database created on the Postgres in TEST_DATABASE_URL (CI starts one).
const url = process.env.TEST_DATABASE_URL;
const WEB = 'https://web.test';
const COURSE = 'sample-system-design';

describe.skipIf(!url)('DELETE /v1/me and GET /v1/lessons/latest (integration)', () => {
  const name = `tk_test_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  let app: Express;

  const ids = async (sqlText: string) =>
    (await conn.db.execute<{ id: string }>(sql.raw(sqlText))).rows.map((r) => r.id);

  // A user with a session, a Google account and progress. Returns the cookie token.
  async function makeUser(email: string, providerUserId: string) {
    const token = randomBytes(32).toString('base64url');
    const [user] = (
      await conn.db.execute<{ id: string }>(sql`insert into users (email) values (${email}) returning id`)
    ).rows;
    await conn.db.execute(sql`insert into oauth_accounts (provider, provider_user_id, user_id)
      values ('google', ${providerUserId}, ${user!.id})`);
    await conn.db.execute(sql`insert into sessions (id, user_id, expires_at)
      values (${sha256Hex(token)}, ${user!.id}, now() + interval '1 day')`);
    await conn.db.execute(sql`insert into lesson_progress (user_id, lesson_id, status)
      select ${user!.id}, id, 'completed' from lessons where published_at is not null`);
    return { id: user!.id, token };
  }
  const as = (token: string, origin: string | null = WEB) => ({
    Cookie: `tk_session=${token}`,
    ...(origin ? { Origin: origin } : {}),
  });

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 3);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
    await seedSampleCourse(conn.db);
    app = createApp({
      env: loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://x:y@localhost/z', CORS_ORIGINS: WEB }),
      db: conn,
      logger: pino({ level: 'silent' }),
    });
  });
  afterAll(async () => {
    await conn?.close();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });
  beforeEach(async () => {
    await conn.db.execute(sql`truncate users cascade`);
  });

  describe('DELETE /v1/me', () => {
    it('deletes the user and every row that belongs to them, and clears the cookie', async () => {
      const ada = await makeUser('ada@example.test', 'g-1');
      const grace = await makeUser('grace@example.test', 'g-2');

      const res = await request(app).delete('/v1/me').set(as(ada.token));
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']).toHaveLength(1); // only the clear, never a refreshed cookie too
      expect(String(res.headers['set-cookie'])).toMatch(/tk_session=;.*Expires=Thu, 01 Jan 1970/);

      // No table keeps a row for her: every table with a user_id column, plus users itself.
      const tables = await ids(`select table_name id from information_schema.columns
        where table_schema = 'public' and column_name = 'user_id'`);
      // A new table with a user_id column fails here on purpose: make sure DELETE /v1/me removes its rows
      // (ON DELETE CASCADE), then add its name to this list.
      expect(tables.sort(), 'a table with user_id is not covered by account deletion').toEqual([
        'lesson_progress',
        'oauth_accounts',
        'sessions',
      ]);
      for (const t of tables) expect(await ids(`select user_id id from ${t} where user_id = '${ada.id}'`)).toEqual([]);
      expect(await ids(`select id from users where id = '${ada.id}'`)).toEqual([]);

      // Someone else's data is untouched, and the old cookie no longer signs in.
      expect(await ids(`select id from users`)).toEqual([grace.id]);
      expect((await ids(`select user_id id from lesson_progress`)).length).toBe(3);
      expect((await request(app).get('/v1/me').set(as(ada.token))).status).toBe(401);
      expect((await request(app).get('/v1/me').set(as(grace.token))).status).toBe(200);
    });

    it('needs a session and an allowed Origin, and deletes nothing otherwise', async () => {
      const ada = await makeUser('ada@example.test', 'g-1');
      const anon = await request(app).delete('/v1/me').set('Origin', WEB);
      expect(anon.status).toBe(401);
      expect(anon.headers['cache-control']).toBe('no-store');
      expect((await request(app).delete('/v1/me').set(as(ada.token, 'https://evil.test'))).status).toBe(403);
      expect((await request(app).delete('/v1/me').set(as(ada.token, null))).status).toBe(403);
      expect(await ids(`select id from users`)).toEqual([ada.id]);
    });

    it('two parallel deletes: one 204, the other 401', async () => {
      const ada = await makeUser('ada@example.com', 'g-1');
      const codes = (await Promise.all([1, 2].map(() => request(app).delete('/v1/me').set(as(ada.token))))).map(
        (r) => r.status,
      );
      expect(codes.sort()).toEqual([204, 401]);
    });

    it('answers the CORS preflight for the website origin only', async () => {
      const res = await request(app).options('/v1/me').set({ Origin: WEB, 'Access-Control-Request-Method': 'DELETE' });
      expect(res.headers['access-control-allow-origin']).toBe(WEB);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(res.headers['access-control-allow-methods']).toContain('DELETE');
    });
  });

  describe('GET /v1/lessons/latest', () => {
    const latest = (query = '') => request(app).get(`/v1/lessons/latest${query}`);
    const slugs = (res: request.Response) => res.body.lessons.map((l: { lesson: { slug: string } }) => l.lesson.slug);

    beforeEach(async () => {
      // Distinct times, so the order is real: how-databases newest, what-system-design oldest.
      await conn.db.execute(sql`update lessons set published_at = case slug
        when 'what-system-design-is' then '2026-12-01T00:00:00Z'::timestamptz
        when 'latency-and-throughput' then '2026-12-02T00:00:00Z'::timestamptz
        when 'how-databases-store-data' then '2026-12-03T00:00:00Z'::timestamptz
        else published_at end`);
    });

    it('lists published lessons newest first, each with its course, and nothing internal', async () => {
      const res = await latest();
      expect(res.status).toBe(200);
      expect(slugs(res)).toEqual(['how-databases-store-data', 'latency-and-throughput', 'what-system-design-is']);
      expect(res.body.lessons[0]).toEqual({
        course: { slug: COURSE, title: 'Sample: System Design' },
        lesson: {
          slug: 'how-databases-store-data',
          title: 'How databases store data',
          summary: 'Pages, indexes and logs.',
          readingMinutes: 1,
          publishedAt: '2026-12-03T00:00:00.000Z',
        },
      });
      expect(JSON.stringify(res.body)).not.toMatch(/"id"|body/);
    });

    it('never shows drafts or lessons scheduled for later, even when they are the newest', async () => {
      await conn.db.execute(sql`update lessons set published_at = now() + interval '1 day'
        where slug = 'latency-and-throughput'`);
      const res = await latest();
      expect(slugs(res)).toEqual(['how-databases-store-data', 'what-system-design-is']);
      expect(JSON.stringify(res.body)).not.toContain('replication-draft');
    });

    it('honours limit (1-50, default 10) and rejects anything else with 400', async () => {
      expect(slugs(await latest('?limit=1'))).toEqual(['how-databases-store-data']);
      expect((await latest('?limit=50')).status).toBe(200);
      for (const bad of ['0', '51', '-1', 'abc', '1.5', '', '1e1', '0x10', '%205', '007x', '007', '07']) {
        const res = await latest(`?limit=${bad}`);
        expect(res.status, `limit=${bad}`).toBe(400);
        expect(res.body.error.code).toBe('bad_request');
        expect(res.headers['cache-control']).toBe('no-store'); // errors are never cached
      }
      expect((await latest()).body.lessons).toHaveLength(3); // default 10 returns all three
    });

    it('is public and cacheable like the rest of the read API', async () => {
      const res = await latest();
      expect(res.headers['cache-control']).toBe('public, max-age=60, s-maxage=300');
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      const again = await latest().set('If-None-Match', res.headers.etag as string);
      expect(again.status).toBe(304);
    });

    it('is not shadowed by a course called "latest"', async () => {
      expect((await request(app).get('/v1/courses/latest')).status).toBe(404);
    });

    it('is one query', async () => {
      const calls: string[] = [];
      const query = conn.pool.query.bind(conn.pool) as (...a: unknown[]) => unknown;
      (conn.pool as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => (
        calls.push(typeof text === 'string' ? text : (text as { text: string }).text),
        query(text, ...rest)
      );
      try {
        await latest('?limit=5');
      } finally {
        (conn.pool as { query: unknown }).query = query;
      }
      expect(calls).toHaveLength(1);
    });

    it('reads the newest rows from the published_at index instead of sorting every lesson', async () => {
      const { rows: course } = await conn.db.execute<{ id: number }>(
        sql`insert into courses (slug, title) values ('bulk', 'Bulk') returning id`,
      );
      const { rows: mod } = await conn.db.execute<{ id: number }>(
        sql`insert into modules (course_id, position, slug, title) values (${course[0]!.id}, 1, 'm', 'M') returning id`,
      );
      try {
        await conn.db.execute(sql`insert into lessons (course_id, module_id, position, slug, title, published_at)
          select ${course[0]!.id}, ${mod[0]!.id}, n, 'l-' || n, 'L ' || n, now() - make_interval(mins => n)
          from generate_series(1, 5000) n`);
        await conn.db.execute(sql`analyze lessons`);
        const q = latestLessonsQuery(conn.db, 10).toSQL();
        // Sorting and sequential scans are switched off for this connection, so the plan only avoids a
        // Sort when the index already delivers the order the query asks for (what this test proves).
        const client = await conn.pool.connect();
        let plan: string;
        try {
          await client.query('set enable_seqscan = off; set enable_sort = off');
          plan = (await client.query(`explain ${q.sql}`, q.params)).rows
            .map((r: Record<string, string>) => r['QUERY PLAN'])
            .join('\n');
        } finally {
          client.release(true); // destroy this connection: it carries the settings above
        }
        expect(plan).toContain('lessons_published_at');
        expect(plan).not.toMatch(/Sort/);
      } finally {
        await conn.db.execute(sql`delete from courses where id = ${course[0]!.id}`);
      }
    });
  });
});
