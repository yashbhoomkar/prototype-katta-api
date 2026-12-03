import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { seedSampleCourse } from '../src/db/sampleContent.js';
import { courses } from '../src/models/courseModel.js';
import { lessons } from '../src/models/lessonModel.js';
import { modules } from '../src/models/moduleModel.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('search and sitemap (integration)', () => {
  const name = `tk_test_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 2);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
    await seedSampleCourse(conn.db);
    const [course] = await conn.db.select().from(courses).where(eq(courses.slug, 'sample-system-design'));
    const [mod] = await conn.db.select().from(modules).where(eq(modules.slug, 'storage'));
    // A lesson scheduled for the future, and a published one with markup in its text.
    await conn.db.insert(lessons).values([
      {
        courseId: course!.id,
        moduleId: mod!.id,
        position: 10,
        slug: 'sharding-scheduled',
        title: 'Sharding and replication',
        bodyMd: 'Replication copies data. Scheduled.',
        publishedAt: new Date(Date.now() + 86_400_000),
      },
      {
        courseId: course!.id,
        moduleId: mod!.id,
        position: 11,
        slug: 'markup',
        title: 'Markup',
        bodyMd: 'Quorum needs w + r > n & never a < b.',
        publishedAt: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    app = createApp({
      env: loadEnv({ DATABASE_URL: testUrl.toString(), NODE_ENV: 'test' }),
      db: conn,
      logger: pino({ level: 'silent' }),
    });
  });
  afterAll(async () => {
    await conn?.close();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });

  describe('GET /v1/search', () => {
    it('finds a published lesson with a highlighted snippet and public cache headers', async () => {
      const res = await request(app).get('/v1/search').query({ q: 'latency' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.body.results[0]).toMatchObject({
        courseSlug: 'sample-system-design',
        lessonSlug: 'latency-and-throughput',
      });
      expect(res.body.results[0].snippet).toMatch(/<mark>[Ll]atency<\/mark>/);
    });

    it('never returns drafts or scheduled lessons', async () => {
      const res = await request(app).get('/v1/search').query({ q: 'replication' });
      expect(res.status).toBe(200);
      expect(res.body.results).toEqual([]);
    });

    it('escapes lesson text so the only markup is <mark>', async () => {
      const res = await request(app).get('/v1/search').query({ q: 'quorum' });
      const snippet: string = res.body.results[0].snippet;
      expect(snippet).toContain('<mark>Quorum</mark>');
      expect(snippet).toContain('&gt;');
      expect(snippet.replaceAll('<mark>', '').replaceAll('</mark>', '')).not.toMatch(/[<>]/);
    });

    it('ranks a title match above a body match', async () => {
      const res = await request(app).get('/v1/search').query({ q: 'databases' });
      expect(res.body.results[0].lessonSlug).toBe('how-databases-store-data');
    });

    it('understands web-style queries and returns nothing for no match', async () => {
      const phrase = await request(app).get('/v1/search').query({ q: '"system design"' });
      expect(phrase.body.results.length).toBeGreaterThan(0);
      const none = await request(app).get('/v1/search').query({ q: 'zzzxqy' });
      expect(none.body.results).toEqual([]);
    });

    it.each([
      ['missing', {}],
      ['too short', { q: 'a' }],
      ['too long', { q: 'x'.repeat(101) }],
      ['blank', { q: '   ' }],
      ['containing NUL', { q: 'a\u0000b' }],
    ])('rejects q that is %s', async (_n, q) => {
      expect((await request(app).get('/v1/search').query(q)).status).toBe(400);
    });

    it('never quotes the body of a lesson that is not free', async () => {
      await conn.db.update(lessons).set({ isFree: false }).where(eq(lessons.slug, 'markup'));
      const res = await request(app).get('/v1/search').query({ q: 'quorum' });
      expect(res.body.results).toEqual([]); // the hidden body is not even searchable
      const byTitle = await request(app).get('/v1/search').query({ q: 'markup' });
      expect(byTitle.body.results[0].lessonSlug).toBe('markup');
      expect(byTitle.body.results[0].snippet).not.toMatch(/needs w/);
      await conn.db.update(lessons).set({ isFree: true }).where(eq(lessons.slug, 'markup'));
    });

    it('returns nothing for a query of only excluded words', async () => {
      const res = await request(app).get('/v1/search').query({ q: '-zzzxqy' });
      expect(res.body.results).toEqual([]);
    });

    it('returns at most 20 results', async () => {
      const [course] = await conn.db.select().from(courses);
      const [mod] = await conn.db.select().from(modules).where(eq(modules.slug, 'foundations'));
      await conn.db.insert(lessons).values(
        Array.from({ length: 25 }, (_v, i) => ({
          courseId: course!.id,
          moduleId: mod!.id,
          position: 100 + i,
          slug: `bulk-${i}`,
          title: `Bulk ${i}`,
          bodyMd: 'zebra',
          publishedAt: new Date('2026-12-01T00:00:00Z'),
        })),
      );
      const res = await request(app).get('/v1/search').query({ q: 'zebra' });
      expect(res.body.results).toHaveLength(20);
      await conn.db.delete(lessons).where(sql`${lessons.slug} like 'bulk-%'`);
    });
  });

  describe('GET /v1/sitemap', () => {
    it('lists published lessons only, in reading order, with cache headers and an ETag', async () => {
      const res = await request(app).get('/v1/sitemap');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300, s-maxage=3600');
      expect(res.headers.etag).toBeDefined();
      expect(res.body.courses).toHaveLength(1);
      const [course] = res.body.courses;
      expect(course.slug).toBe('sample-system-design');
      expect(Date.parse(course.updatedAt)).not.toBeNaN();
      expect(course.lessons.map((l: { slug: string }) => l.slug)).toEqual([
        'what-system-design-is',
        'latency-and-throughput',
        'how-databases-store-data',
        'markup',
      ]);
      expect(Date.parse(course.lessons[0].updatedAt)).not.toBeNaN();
    });

    it('answers 304 to a matching ETag', async () => {
      const first = await request(app).get('/v1/sitemap');
      const again = await request(app).get('/v1/sitemap').set('If-None-Match', first.headers.etag!);
      expect(again.status).toBe(304);
    });

    it('uses one query for the whole sitemap', async () => {
      const queries: string[] = [];
      const orig = conn.pool.query.bind(conn.pool) as (...a: unknown[]) => unknown;
      (conn.pool as unknown as { query: unknown }).query = (...a: unknown[]) => {
        queries.push(String((a[0] as { text?: string })?.text ?? a[0]));
        return orig(...a);
      };
      await request(app).get('/v1/sitemap');
      (conn.pool as unknown as { query: unknown }).query = orig;
      expect(queries).toHaveLength(1);
    });
  });
});
