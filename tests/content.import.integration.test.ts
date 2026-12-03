import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { importCourse, planCourseImport } from '../src/content/importCourse.js';
import { readContent, type CourseInput } from '../src/content/readCourse.js';
import { courses } from '../src/models/courseModel.js';
import { lessonRevisions, lessons } from '../src/models/lessonModel.js';
import { modules } from '../src/models/moduleModel.js';

// Runs against a throwaway database created on the Postgres in TEST_DATABASE_URL (CI starts one).
const url = process.env.TEST_DATABASE_URL;
const FIXTURE = path.resolve('tests/fixtures/course');

describe.skipIf(!url)('content import (integration)', () => {
  const name = `tk_import_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  const dirs: string[] = [];
  let dir: string; // a fresh copy of the fixture for each test

  beforeAll(async () => {
    admin = connectDb(url!, 1);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const testUrl = new URL(url!);
    testUrl.pathname = `/${name}`;
    conn = connectDb(testUrl.toString(), 2);
    await migrate(conn.db, { migrationsFolder: 'migrations' });
  });

  afterAll(async () => {
    await conn?.close();
    // pool.end() can resolve while the sockets are still closing; dropping the database under a
    // closing socket makes Postgres report an error nobody is listening for.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });

  beforeEach(async () => {
    await conn.db.delete(courses); // cascades to modules, lessons and revisions
    dir = mkdtempSync(path.join(tmpdir(), 'tk-import-'));
    dirs.push(dir);
    cpSync(FIXTURE, dir, { recursive: true });
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const load = async (): Promise<CourseInput> => {
    const res = await readContent(dir);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    return res.courses[0]!;
  };
  const run = async () => importCourse(conn.db, await load());
  const edit = (file: string, fn: (text: string) => string) => {
    const f = path.join(dir, file);
    writeFileSync(f, fn(readFileSync(f, 'utf8')));
  };
  const revisionCount = async () => (await conn.db.select().from(lessonRevisions)).length;
  const layout = async () => {
    const rows = await conn.db
      .select({ module: modules.position, position: lessons.position, slug: lessons.slug, id: lessons.id })
      .from(lessons)
      .innerJoin(modules, eq(lessons.moduleId, modules.id))
      .orderBy(asc(modules.position), asc(lessons.position));
    return rows;
  };

  it('the first import creates the course, modules, lessons and one revision per lesson', async () => {
    const report = await run();
    expect(report).toEqual({
      slug: 'fixture-course',
      course: 'created',
      modules: { created: 2, updated: 0, unchanged: 0 },
      lessons: { created: 3, updated: 0, unchanged: 0 },
      revisions: 3,
      missingModules: [],
      missingLessons: [],
    });

    const [course] = await conn.db.select().from(courses);
    expect(course).toMatchObject({ slug: 'fixture-course', status: 'open', position: 3 });
    expect((await layout()).map((l) => [l.module, l.position, l.slug])).toEqual([
      [1, 1, 'what-it-is'],
      [1, 2, 'latency-basics'],
      [2, 1, 'indexes'],
    ]);

    const [first] = await conn.db.select().from(lessons).where(eq(lessons.slug, 'what-it-is'));
    expect(first!.bodyBlocks).not.toEqual([]);
    expect((first!.headings as { text: string }[]).map((h) => h.text)).toEqual(['Why it matters']);
    expect(first!.readingMinutes).toBeGreaterThanOrEqual(1);
    expect(first!.publishedAt?.toISOString()).toBe('2026-01-05T09:00:00.000Z');
    const [draft] = await conn.db.select().from(lessons).where(eq(lessons.slug, 'indexes'));
    expect(draft!.publishedAt).toBeNull();

    const revisions = await conn.db.select().from(lessonRevisions);
    expect(revisions.map((r) => r.savedBy)).toEqual(['import', 'import', 'import']);
  });

  it('a second import changes nothing and writes no revisions', async () => {
    await run();
    const before = await conn.db.select().from(lessons).orderBy(asc(lessons.id));
    const report = await run();
    expect(report).toMatchObject({
      course: 'unchanged',
      modules: { created: 0, updated: 0, unchanged: 2 },
      lessons: { created: 0, updated: 0, unchanged: 3 },
      revisions: 0,
    });
    expect(await revisionCount()).toBe(3);
    // Not even updated_at moves.
    expect(await conn.db.select().from(lessons).orderBy(asc(lessons.id))).toEqual(before);
  });

  it('an edited lesson writes exactly one revision', async () => {
    await run();
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('First paragraph', 'Edited paragraph'));
    const report = await run();
    expect(report.lessons).toEqual({ created: 0, updated: 1, unchanged: 2 });
    expect(await revisionCount()).toBe(4);
    const [lesson] = await conn.db.select().from(lessons).where(eq(lessons.slug, 'what-it-is'));
    expect(lesson!.bodyMd).toContain('Edited paragraph');
    const mine = await conn.db.select().from(lessonRevisions).where(eq(lessonRevisions.lessonId, lesson!.id));
    expect(mine).toHaveLength(2);
    expect(mine.at(-1)!.bodyMd).toContain('Edited paragraph');
  });

  it('changing only the summary or publish date updates the lesson but writes no revision', async () => {
    await run();
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('A first lesson.', 'A better summary.'));
    edit('02-storage/01-indexes.md', (t) => t.replace('published_at:', 'published_at: 2026-02-01'));
    const report = await run();
    expect(report.lessons).toEqual({ created: 0, updated: 2, unchanged: 1 });
    expect(report.revisions).toBe(0);
    expect(await revisionCount()).toBe(3);
  });

  it('moves a lesson to another module and pushes the others down', async () => {
    await run();
    const ids = new Map((await layout()).map((l) => [l.slug, l.id]));

    // "indexes" goes from module 2 to the front of module 1; "what-it-is" moves from 1 to 3.
    const f = (n: string) => path.join(dir, n);
    renameSync(f('01-foundations/01-what-it-is.md'), f('01-foundations/03-what-it-is.md'));
    renameSync(f('02-storage/01-indexes.md'), f('01-foundations/01-indexes.md'));

    const report = await run();
    // "latency-basics" keeps its place, so only two lessons are written.
    expect(report.lessons).toEqual({ created: 0, updated: 2, unchanged: 1 });
    expect(report.revisions).toBe(0);
    const after = await layout();
    expect(after.map((l) => [l.module, l.position, l.slug])).toEqual([
      [1, 1, 'indexes'],
      [1, 2, 'latency-basics'],
      [1, 3, 'what-it-is'],
    ]);
    // Same rows, not copies: ids (and so revisions) follow the lesson.
    for (const l of after) expect(l.id).toBe(ids.get(l.slug));
  });

  it('swaps two lessons in place', async () => {
    await run();
    const f = (n: string) => path.join(dir, '01-foundations', n);
    renameSync(f('01-what-it-is.md'), f('tmp.md'));
    renameSync(f('02-latency.md'), f('01-latency.md'));
    renameSync(f('tmp.md'), f('02-what-it-is.md'));
    const report = await run();
    expect(report.lessons.updated).toBe(2);
    expect((await layout()).map((l) => [l.module, l.position, l.slug])).toEqual([
      [1, 1, 'latency-basics'],
      [1, 2, 'what-it-is'],
      [2, 1, 'indexes'],
    ]);
  });

  it('swaps two modules (their slugs trade places) without a constraint error', async () => {
    await run();
    const a = path.join(dir, '01-foundations');
    const b = path.join(dir, '02-storage');
    renameSync(a, path.join(dir, 'tmp'));
    renameSync(b, path.join(dir, '01-storage'));
    renameSync(path.join(dir, 'tmp'), path.join(dir, '02-foundations'));
    const report = await run();
    expect(report.modules).toEqual({ created: 0, updated: 2, unchanged: 0 });
    const mods = await conn.db.select().from(modules).orderBy(asc(modules.position));
    expect(mods.map((m) => [m.position, m.slug])).toEqual([
      [1, 'storage'],
      [2, 'foundations'],
    ]);
    // Lessons followed their folders.
    expect((await layout()).map((l) => [l.module, l.slug])).toEqual([
      [1, 'indexes'],
      [2, 'what-it-is'],
      [2, 'latency-basics'],
    ]);
  });

  it('reports a lesson that is no longer in the folder and keeps it', async () => {
    await run();
    rmSync(path.join(dir, '01-foundations/02-latency.md'));
    const report = await run();
    expect(report.missingLessons).toEqual(['latency-basics']);
    expect(report.lessons).toEqual({ created: 0, updated: 0, unchanged: 2 });
    expect(await conn.db.select().from(lessons).where(eq(lessons.slug, 'latency-basics'))).toHaveLength(1);
  });

  it('moves a missing lesson aside when a new lesson takes its position', async () => {
    await run();
    rmSync(path.join(dir, '01-foundations/02-latency.md'));
    writeFileSync(
      path.join(dir, '01-foundations/02-fresh.md'),
      '---\ntitle: Fresh\nis_free: true\n---\n\n# Fresh\n\nNew.\n',
    );
    const report = await run();
    expect(report.missingLessons).toEqual(['latency-basics']);
    expect(report.lessons.created).toBe(1);
    expect((await layout()).map((l) => [l.module, l.position, l.slug])).toEqual([
      [1, 1, 'what-it-is'],
      [1, 2, 'fresh'],
      [1, 3, 'latency-basics'],
      [2, 1, 'indexes'],
    ]);
  });

  it('a dry run reports the changes and writes nothing', async () => {
    const first = await planCourseImport(conn.db, await load());
    expect(first).toMatchObject({ course: 'created', lessons: { created: 3 }, revisions: 3 });
    expect(await conn.db.select().from(courses)).toHaveLength(0);

    await run();
    const snapshot = await Promise.all([
      conn.db.select().from(courses),
      conn.db.select().from(modules),
      conn.db.select().from(lessons),
      conn.db.select().from(lessonRevisions),
    ]);
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('First paragraph', 'Edited paragraph'));
    rmSync(path.join(dir, '02-storage'), { recursive: true });
    const plan = await planCourseImport(conn.db, await load());
    expect(plan).toMatchObject({
      lessons: { updated: 1 },
      revisions: 1,
      missingLessons: ['indexes'],
      missingModules: ['storage'],
    });
    expect(
      await Promise.all([
        conn.db.select().from(courses),
        conn.db.select().from(modules),
        conn.db.select().from(lessons),
        conn.db.select().from(lessonRevisions),
      ]),
    ).toEqual(snapshot);
  });

  it('is all or nothing: a failure part-way rolls the whole course back', async () => {
    await run();
    // Module 2 is renamed to the slug a module the folder no longer lists still holds.
    await conn.db.insert(modules).values({
      courseId: (await conn.db.select().from(courses))[0]!.id,
      position: 3,
      slug: 'taken',
      title: 'Old module',
    });
    edit('course.yaml', (t) => t.replace('Fixture course', 'Retitled'));
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('First paragraph', 'Edited paragraph'));
    renameSync(path.join(dir, '02-storage'), path.join(dir, '02-taken'));

    await expect(run()).rejects.toThrow();
    const [course] = await conn.db.select().from(courses);
    expect(course!.title).toBe('Fixture course');
    expect(await revisionCount()).toBe(3);
    const [lesson] = await conn.db.select().from(lessons).where(eq(lessons.slug, 'what-it-is'));
    expect(lesson!.bodyMd).not.toContain('Edited paragraph');
  });

  it('two imports of the same course at once end with one consistent result', async () => {
    const input = await load();
    await Promise.all([importCourse(conn.db, input), importCourse(conn.db, input)]);
    expect(await conn.db.select().from(courses)).toHaveLength(1);
    expect(await conn.db.select().from(lessons)).toHaveLength(3);
    expect(await revisionCount()).toBe(3);
  });

  it('treats a block with an undefined field as unchanged on the next import', async () => {
    // jsonb drops undefined keys; the comparison must not see that as an edit.
    const input = await load();
    input.modules[0]!.lessons[0]!.blocks = [{ type: 'code', lang: undefined as unknown as string, code: 'x' }];
    await importCourse(conn.db, input);
    const report = await importCourse(conn.db, input);
    expect(report.lessons).toEqual({ created: 0, updated: 0, unchanged: 3 });
  });
});
