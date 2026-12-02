import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { seedSampleCourse } from '../src/db/sampleContent.js';
import { courses, listCourses } from '../src/models/courseModel.js';
import { findCourseContents, modules } from '../src/models/moduleModel.js';
import { findPublishedLesson, lessons } from '../src/models/lessonModel.js';

// Runs against a throwaway database created on the Postgres in TEST_DATABASE_URL (CI starts one).
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('content tables (integration)', () => {
  const name = `tk_test_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 2);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
    await seedSampleCourse(conn.db);
  });

  afterAll(async () => {
    await conn?.close();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });

  it('creates the four tables with row level security on', async () => {
    const res = await conn.db.execute<{ relname: string; relrowsecurity: boolean }>(
      sql`select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`,
    );
    expect(res.rows).toEqual([
      { relname: 'courses', relrowsecurity: true },
      { relname: 'lesson_revisions', relrowsecurity: true },
      { relname: 'lessons', relrowsecurity: true },
      { relname: 'modules', relrowsecurity: true },
    ]);
  });

  it('lists courses with only published lessons counted', async () => {
    const list = await listCourses(conn.db);
    expect(list).toEqual([expect.objectContaining({ slug: 'sample-system-design', status: 'open', lessonCount: 3 })]);
  });

  it('builds the table of contents in order, without drafts', async () => {
    const toc = await findCourseContents(conn.db, 'sample-system-design');
    expect(toc?.modules.map((m) => [m.position, m.slug, m.lessons.map((l) => l.slug)])).toEqual([
      [1, 'foundations', ['what-system-design-is', 'latency-and-throughput']],
      [2, 'storage', ['how-databases-store-data']],
    ]);
    expect(await findCourseContents(conn.db, 'no-such-course')).toBeUndefined();
  });

  it('finds a lesson with previous and next across modules', async () => {
    const found = await findPublishedLesson(conn.db, 'sample-system-design', 'latency-and-throughput');
    expect(found?.lesson.title).toBe('Latency and throughput');
    expect(found?.module).toEqual({ position: 1, slug: 'foundations', title: 'Foundations' });
    expect(found?.previous?.slug).toBe('what-system-design-is');
    expect(found?.next?.slug).toBe('how-databases-store-data');
    expect(found?.lesson.headings).toEqual([{ level: 2, text: 'They are different' }]);

    const first = await findPublishedLesson(conn.db, 'sample-system-design', 'what-system-design-is');
    expect(first?.previous).toBeNull();
  });

  it('never returns drafts or lessons scheduled for later', async () => {
    expect(await findPublishedLesson(conn.db, 'sample-system-design', 'replication-draft')).toBeUndefined();
    await conn.db
      .update(lessons)
      .set({ publishedAt: sql`now() + interval '1 day'` })
      .where(eq(lessons.slug, 'how-databases-store-data'));
    try {
      expect(await findPublishedLesson(conn.db, 'sample-system-design', 'how-databases-store-data')).toBeUndefined();
      const next = await findPublishedLesson(conn.db, 'sample-system-design', 'latency-and-throughput');
      expect(next?.next).toBeNull();
    } finally {
      await seedSampleCourse(conn.db);
    }
  });

  it('rejects bad slugs, duplicate slugs and a module from another course', async () => {
    await expect(conn.db.insert(courses).values({ slug: 'Bad Slug', title: 'x' })).rejects.toThrow();

    const [course] = await conn.db.select().from(courses).where(eq(courses.slug, 'sample-system-design'));
    const [mod] = await conn.db.select().from(modules).where(eq(modules.slug, 'foundations'));
    await expect(
      conn.db
        .insert(lessons)
        .values({ courseId: course!.id, moduleId: mod!.id, position: 9, slug: 'what-system-design-is', title: 'dup' }),
    ).rejects.toThrow();

    const [other] = await conn.db.insert(courses).values({ slug: 'other-course', title: 'Other' }).returning();
    const err = await conn.db
      .insert(lessons)
      .values({ courseId: other!.id, moduleId: mod!.id, position: 99, slug: 'stray', title: 'Stray' })
      .then(
        () => undefined,
        (e: { cause?: { constraint?: string } }) => e,
      );
    expect(err?.cause?.constraint).toBe('lessons_module_same_course');
    await conn.db.delete(courses).where(eq(courses.id, other!.id));
  });

  it('seeding twice changes nothing', async () => {
    const before = await conn.db.select({ n: sql<number>`count(*)::int` }).from(lessons);
    await seedSampleCourse(conn.db);
    const after = await conn.db.select({ n: sql<number>`count(*)::int` }).from(lessons);
    expect(after).toEqual(before);
  });
});
