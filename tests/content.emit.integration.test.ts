import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connectDb, type DbConnection } from '../src/db/index.js';
import { withPublishAt } from '../src/content/cli.js';
import { dollarQuote, emitSql } from '../src/content/emitSql.js';
import { importCourse } from '../src/content/importCourse.js';
import { readContent, type CourseInput } from '../src/content/readCourse.js';
import { courses } from '../src/models/courseModel.js';
import { lessonRevisions, lessons } from '../src/models/lessonModel.js';
import { modules } from '../src/models/moduleModel.js';

const url = process.env.TEST_DATABASE_URL;
const FIXTURE = path.resolve('tests/fixtures/course');

describe('dollarQuote', () => {
  it('picks a tag that is absent from the text, retrying on a collision', () => {
    const tags = ['clash', 'clash', 'fresh'];
    const text = 'a $$ b $clash$ c';
    expect(dollarQuote(text, () => tags.shift()!)).toBe(`$fresh$${text}$fresh$`);
  });
  it('does not let a text ending in the start of the delimiter close the quote early', () => {
    const tags = ['abc', 'xyz'];
    expect(dollarQuote('ends with $abc', () => tags.shift()!)).toBe('$xyz$ends with $abc$xyz$');
  });
  it('rejects NUL and malformed tags', () => {
    expect(() => dollarQuote('a\0b')).toThrow(/NUL/);
    expect(() => dollarQuote('x', () => 'a$b')).toThrow(/tag/);
  });
});

describe.skipIf(!url)('content import via --emit-sql (integration)', () => {
  const name = `tk_emit_${randomBytes(4).toString('hex')}`;
  let admin: DbConnection;
  let conn: DbConnection;
  const dirs: string[] = [];
  let dir: string;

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
    await new Promise((resolve) => setTimeout(resolve, 100));
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.close();
  });
  beforeEach(async () => {
    await conn.db.delete(courses);
    dir = mkdtempSync(path.join(tmpdir(), 'tk-emit-'));
    dirs.push(dir);
    cpSync(FIXTURE, dir, { recursive: true });
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const load = async (): Promise<CourseInput[]> => {
    const res = await readContent(dir);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    return res.courses;
  };
  const script = async () => emitSql(await load());
  // Plain query protocol: the whole script goes in as one string, like the SQL editor does.
  const apply = async (text: string) => void (await conn.pool.query(text));
  const edit = (file: string, fn: (t: string) => string) => {
    const f = path.join(dir, file);
    writeFileSync(f, fn(readFileSync(f, 'utf8')));
  };
  const revisionCount = async () => (await conn.db.select().from(lessonRevisions)).length;

  // Everything except ids and timestamps, which differ between two runs.
  const snapshot = async () => {
    const [c, m, l, r] = await Promise.all([
      conn.db.select().from(courses).orderBy(asc(courses.slug)),
      conn.db.select().from(modules).orderBy(asc(modules.position)),
      conn.db.select().from(lessons).orderBy(asc(lessons.slug)),
      conn.db.select().from(lessonRevisions),
    ]);
    const modulePosition = new Map(m.map((x) => [x.id, x.position]));
    const lessonSlug = new Map(l.map((x) => [x.id, x.slug]));
    const strip = (row: object) => {
      const rest: Record<string, unknown> = { ...row };
      for (const k of ['id', 'createdAt', 'updatedAt', 'courseId', 'moduleId', 'lessonId']) delete rest[k];
      return rest;
    };
    return {
      courses: c.map(strip),
      modules: m.map(strip),
      lessons: l.map((x) => ({ ...strip(x), module: modulePosition.get(x.moduleId) })),
      revisions: r
        .map((x) => ({ ...strip(x), lesson: lessonSlug.get(x.lessonId) }))
        .sort((a, b) => String(a.lesson).localeCompare(String(b.lesson))),
    };
  };

  it('applied to an empty database it equals a direct import', async () => {
    for (const c of await load()) await importCourse(conn.db, c);
    const direct = await snapshot();
    await conn.db.delete(courses);

    await apply(await script());
    expect(await snapshot()).toEqual(direct);
    expect(direct.lessons).toHaveLength(3);
  });

  it('applying it again changes nothing, not even updated_at, and adds no revision', async () => {
    const text = await script();
    await apply(text);
    const before = await conn.db.select().from(lessons).orderBy(asc(lessons.id));
    const courseBefore = await conn.db.select().from(courses);
    const moduleBefore = await conn.db.select().from(modules).orderBy(asc(modules.id));
    const revs = await revisionCount();
    await apply(text);
    await apply(await script()); // a fresh emit uses other quote tags: same result
    expect(await conn.db.select().from(lessons).orderBy(asc(lessons.id))).toEqual(before);
    expect(await conn.db.select().from(courses)).toEqual(courseBefore);
    expect(await conn.db.select().from(modules).orderBy(asc(modules.id))).toEqual(moduleBefore);
    expect(await revisionCount()).toBe(revs);
  });

  it('an edited lesson adds exactly one revision; a summary-only edit adds none', async () => {
    await apply(await script());
    const revs = await revisionCount();
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('A first lesson.', 'A better summary.'));
    await apply(await script());
    expect(await revisionCount()).toBe(revs);
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('First paragraph', 'Edited paragraph'));
    await apply(await script());
    expect(await revisionCount()).toBe(revs + 1);
  });

  it('stores bodies with $$ and $tag$-like text exactly, and cannot be injected', async () => {
    const nasty = "$$ ; DROP TABLE lessons; -- $tk$ $t0123$ '' \\ $";
    edit('01-foundations/01-what-it-is.md', (t) => t.replace('First paragraph', () => `Cost ${nasty} end`));
    // The first tags the emitter draws collide with the text, so it has to retry.
    const draws = ['tk', 't0123', 'ok1'];
    let n = 0;
    await apply(emitSql(await load(), { randomTag: () => draws[Math.min(n++, draws.length - 1)]! }));
    const rows = await conn.db.select().from(lessons);
    const lesson = rows.find((l) => l.slug === 'what-it-is')!;
    expect(lesson.bodyMd).toContain(`Cost ${nasty} end`);
    expect(rows).toHaveLength(3);
  });

  it('swaps lessons and moves a missing lesson aside, like a direct import', async () => {
    await apply(await script());
    const f = (n: string) => path.join(dir, '01-foundations', n);
    renameSync(f('01-what-it-is.md'), f('tmp.md'));
    renameSync(f('02-latency.md'), f('01-latency.md'));
    renameSync(f('tmp.md'), f('02-what-it-is.md'));
    await apply(await script());
    const layout = async () =>
      (await conn.db.select().from(lessons)).map((r) => `${r.moduleId}:${r.position}:${r.slug}`).sort();
    const first = await layout();
    expect(first.map((s) => s.split(':').slice(1).join(':')).sort()).toEqual([
      '1:indexes',
      '1:latency-basics',
      '2:what-it-is',
    ]);

    // A lesson only the database has, sitting where a folder lesson belongs.
    await conn.db.execute(sql`update lessons set slug = 'gone' where slug = 'indexes'`);
    await apply(await script());
    const all = await conn.db.select().from(lessons);
    expect(all.map((r) => r.slug).sort()).toEqual(['gone', 'indexes', 'latency-basics', 'what-it-is']);
    expect(all.find((r) => r.slug === 'gone')!.position).toBe(2);
  });

  it('--publish-at only fills lessons that have no date', async () => {
    await apply(emitSql(withPublishAt(await load(), new Date('2027-01-01T00:00:00Z'))));
    const rows = await conn.db.select().from(lessons);
    const by = Object.fromEntries(rows.map((r) => [r.slug, r.publishedAt?.toISOString()]));
    expect(by['what-it-is']).toBe('2026-01-05T09:00:00.000Z');
    expect(by['indexes']).toBe('2027-01-01T00:00:00.000Z');
  });

  it('an empty published_at leaves a date set in the database alone, in the script and in a direct import', async () => {
    await apply(await script());
    await conn.db.execute(sql`update lessons set published_at = '2030-05-05T00:00:00Z' where slug = 'indexes'`);
    await apply(await script());
    const date = async () => (await conn.db.select().from(lessons)).find((l) => l.slug === 'indexes')!.publishedAt;
    expect(await date()).toEqual(new Date('2030-05-05T00:00:00Z'));
    for (const c of await load()) await importCourse(conn.db, c);
    expect(await date()).toEqual(new Date('2030-05-05T00:00:00Z'));
  });
});
