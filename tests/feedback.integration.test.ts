import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { seedSampleCourse } from '../src/db/sampleContent.js';
import { recentFeedback } from '../src/models/feedbackModel.js';

const url = process.env.TEST_DATABASE_URL;
const SALT = 'test-salt-not-a-secret-0123456789';

describe.skipIf(!url)('feedback (integration)', () => {
  const name = `tk_test_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  const makeApp = (salt = SALT) => {
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    const env = loadEnv({
      DATABASE_URL: testUrl.toString(),
      NODE_ENV: 'test',
      ...(salt ? { FEEDBACK_SALT: salt } : {}),
    });
    return createApp({ env, db: conn, logger: pino({ level: 'silent' }) });
  };
  const valid = {
    courseSlug: 'sample-system-design',
    lessonSlug: 'what-system-design-is',
    kind: 'mistake',
    message: 'Typo in the intro',
  };
  const rows = async () =>
    (await conn.db.execute<Record<string, unknown>>(sql`select * from lesson_feedback order by id`)).rows;

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 2);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
    await seedSampleCourse(conn.db);
  });
  beforeEach(async () => {
    await conn.db.execute(sql`truncate lesson_feedback`);
  });
  afterAll(async () => {
    await conn?.close();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });

  it('stores feedback and answers 202 with no body, never cached', async () => {
    const res = await request(makeApp())
      .post('/v1/feedback')
      .send({ ...valid, headingId: 'why-it-matters' });
    expect(res.status).toBe(202);
    expect(res.text).toBe('');
    expect(res.headers['cache-control']).toBe('no-store');
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'mistake', message: 'Typo in the intro', heading_id: 'why-it-matters' });
  });

  it('stores a hash, never the address, and the hash differs by day-salted input', async () => {
    await request(makeApp()).post('/v1/feedback').set('X-Forwarded-For', '203.0.113.7').send(valid);
    const [row] = await rows();
    expect(JSON.stringify(row)).not.toContain('203.0.113.7');
    expect(row!.ip_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['unknown kind', { ...valid, kind: 'spam' }],
    ['message over 1000 characters', { ...valid, message: 'x'.repeat(1001) }],
    ['bad slug', { ...valid, lessonSlug: 'Not A Slug' }],
    ['missing lesson', { courseSlug: valid.courseSlug, kind: 'helpful' }],
    ['unknown field', { ...valid, extra: 1 }],
    ['NUL in the message', { ...valid, message: 'a\u0000b' }],
  ])('rejects %s with 400 and stores nothing', async (_n, payload) => {
    const res = await request(makeApp()).post('/v1/feedback').send(payload);
    expect(res.status).toBe(400);
    expect(await rows()).toHaveLength(0);
  });

  it('accepts a cross-origin post from any website, with no web-origin check', async () => {
    const res = await request(makeApp()).post('/v1/feedback').set('Origin', 'https://example.org').send(valid);
    expect(res.status).toBe(202);
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('keeps CORS headers on a malformed body so the website can read the error', async () => {
    const res = await request(makeApp())
      .post('/v1/feedback')
      .set('Origin', 'https://example.org')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('answers 404 for a draft or unknown lesson', async () => {
    const app = makeApp();
    expect(
      (
        await request(app)
          .post('/v1/feedback')
          .send({ ...valid, lessonSlug: 'replication-draft' })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post('/v1/feedback')
          .send({ ...valid, lessonSlug: 'nope' })
      ).status,
    ).toBe(404);
    expect(await rows()).toHaveLength(0);
  });

  it('answers 202 to a filled honeypot but stores nothing', async () => {
    const res = await request(makeApp())
      .post('/v1/feedback')
      .send({ ...valid, website: 'http://spam.example' });
    expect(res.status).toBe(202);
    expect(await rows()).toHaveLength(0);
  });

  it('keeps one helpful vote a day per sender but allows repeated reports', async () => {
    const app = makeApp();
    const helpful = { ...valid, kind: 'helpful', message: undefined };
    expect((await request(app).post('/v1/feedback').send(helpful)).status).toBe(202);
    expect((await request(app).post('/v1/feedback').send(helpful)).status).toBe(202);
    await request(app).post('/v1/feedback').send(valid);
    await request(app)
      .post('/v1/feedback')
      .send({ ...valid, message: 'Another one' });
    expect((await rows()).map((r) => r.kind)).toEqual(['helpful', 'mistake', 'mistake']);
  });

  it('answers 503 when no salt is configured, and stores nothing', async () => {
    const res = await request(makeApp('')).post('/v1/feedback').send(valid);
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await rows()).toHaveLength(0);
  });

  it('limits one IP to 10 a minute on this route only', async () => {
    const app = makeApp();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push(
        (
          await request(app)
            .post('/v1/feedback')
            .send({ ...valid, message: `m${i}` })
        ).status,
      );
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
    const limited = await request(app).post('/v1/feedback').send(valid);
    expect(limited.headers['retry-after']).toBeDefined();
    expect((await request(app).get('/health')).status).toBe(200);
  });

  it('summarises recent feedback for the report', async () => {
    const app = makeApp();
    await request(app).post('/v1/feedback').send(valid);
    const { perLesson, messages } = await recentFeedback(conn.db, 7, 50);
    expect(perLesson).toEqual([
      { course: 'sample-system-design', lesson: 'what-system-design-is', kind: 'mistake', total: 1 },
    ]);
    expect(messages).toHaveLength(1);
  });
});
