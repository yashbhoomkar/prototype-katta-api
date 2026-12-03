import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LessonFormatError } from '../src/content/compile.js';
import { formatErrors } from '../src/content/cli.js';
import { readContent } from '../src/content/readCourse.js';

const FIXTURE = path.resolve('tests/fixtures/course');
const dirs: string[] = [];

// A writable copy of the fixture course, for tests that break something in it.
function copyFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tk-content-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}
const write = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const lesson = (extra = '', body = '# Title\n\nText.') => `---\ntitle: T\nis_free: true\n${extra}---\n\n${body}\n`;

async function errorsOf(dir: string, compile?: Parameters<typeof readContent>[1]) {
  const res = await readContent(dir, compile);
  if (res.ok) throw new Error('expected errors');
  return res.errors;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('readContent', () => {
  it('reads the fixture course', async () => {
    const res = await readContent(FIXTURE);
    if (!res.ok) throw new Error(formatErrors(res.errors));
    const [course] = res.courses;
    expect(course).toMatchObject({ slug: 'fixture-course', status: 'open', position: 3 });
    expect(course!.modules.map((m) => [m.position, m.slug, m.title, m.summary])).toEqual([
      [1, 'foundations', 'Foundations', 'The basics.'],
      [2, 'storage', 'Storage', ''],
    ]);
    const lessons = course!.modules.flatMap((m) => m.lessons);
    // The slug comes from the file name unless the front matter sets one.
    expect(lessons.map((l) => [l.position, l.slug, l.isFree])).toEqual([
      [1, 'what-it-is', true],
      [2, 'latency-basics', false],
      [1, 'indexes', true],
    ]);
    expect(lessons.map((l) => l.publishedAt?.toISOString() ?? null)).toEqual([
      '2026-01-05T09:00:00.000Z',
      '2026-01-06T00:00:00.000Z',
      null,
    ]);
    expect(lessons[0]!.bodyMd.startsWith('# What it is')).toBe(true);
    expect(lessons[0]!.headings.map((h) => h.text)).toEqual(['Why it matters']);
    expect(lessons[0]!.blocks.length).toBeGreaterThan(0);
    expect(lessons[0]!.readingMinutes).toBeGreaterThanOrEqual(1);
  });

  it('reads a folder of courses', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tk-content-'));
    dirs.push(root);
    cpSync(FIXTURE, path.join(root, 'a'), { recursive: true });
    cpSync(FIXTURE, path.join(root, 'b'), { recursive: true });
    write(root, 'b/course.yaml', 'slug: second\ntitle: Second\nstatus: coming_soon\n');
    const res = await readContent(root);
    expect(res.ok && res.courses.map((c) => c.slug)).toEqual(['fixture-course', 'second']);
  });

  it('reports every problem at once, each with its file', async () => {
    const dir = copyFixture();
    write(dir, 'course.yaml', 'slug: Bad Slug\ntitle: X\nstatus: open\nsumary: typo\n');
    write(dir, '01-foundations/03-a.md', lesson());
    write(dir, '01-foundations/05-other.md', lesson()); // leaves a gap at 4
    write(dir, '02-storage/01-dup.md', lesson()); // position 1 twice
    write(dir, '02-storage/02-bad-date.md', lesson('published_at: next week\n'));
    const errors = await errorsOf(dir);
    const text = formatErrors(errors);
    expect(text).toContain('course.yaml  slug: lowercase letters');
    expect(text).toContain('course.yaml  Unrecognized key');
    expect(text).toContain('01-foundations  Lesson numbers skip 4');
    expect(text).toContain('Lesson number 1 is already used by');
    expect(text).toContain('02-bad-date.md  published_at: must be an ISO date');
    expect(errors.every((e) => e.file.length > 0)).toBe(true);
  });

  it('rejects duplicate slugs across modules and bad names', async () => {
    const dir = copyFixture();
    write(dir, '02-storage/02-what-it-is.md', lesson()); // same slug as lesson 1
    write(dir, '03-storage/module.yaml', 'title: Again\n'); // same module slug "storage"
    write(dir, '04-Bad_Name/module.yaml', 'title: Bad\n');
    write(dir, '01-foundations/notes.md', lesson());
    write(dir, '05-empty/01-a.md', lesson()); // no module.yaml
    const text = formatErrors(await errorsOf(dir));
    expect(text).toContain('Lesson slug "what-it-is" is already used by');
    expect(text).toContain('Module slug "storage" is already used by');
    expect(text).toContain('04-Bad_Name  Module folders are named NN-slug');
    expect(text).toContain('notes.md  Lesson files are named NN-slug.md');
    expect(text).toContain('05-empty/module.yaml  File is missing');
  });

  it('rejects module gaps and zero numbers', async () => {
    const dir = copyFixture();
    write(dir, '04-more/module.yaml', 'title: More\n');
    write(dir, '00-zero/module.yaml', 'title: Zero\n');
    const text = formatErrors(await errorsOf(dir));
    expect(text).toContain('Module numbers skip 3');
    expect(text).toContain('Module numbers start at 1');
  });

  it('rejects bad or missing front matter, with line numbers for YAML errors', async () => {
    const dir = copyFixture();
    write(dir, '01-foundations/03-none.md', '# No front matter\n');
    write(dir, '01-foundations/04-bad.md', '---\ntitle: [unclosed\nis_free: true\n---\nBody\n');
    write(dir, '01-foundations/05-types.md', '---\ntitle: ""\nis_free: "yes"\n---\nBody\n');
    const errors = await errorsOf(dir);
    expect(errors).toContainEqual(expect.objectContaining({ file: '01-foundations/03-none.md', line: 1 }));
    expect(errors.find((e) => e.file.endsWith('04-bad.md'))?.line).toBeGreaterThanOrEqual(2);
    const text = formatErrors(errors);
    expect(text).toContain('title: must not be empty');
    expect(text).toContain('is_free: Invalid input');
  });

  it('turns a compile error into a file line number', async () => {
    const dir = copyFixture();
    // Front matter is 4 lines and one blank line follows, so body line 3 is file line 8.
    write(dir, '01-foundations/03-broken.md', lesson('', 'one\n\nBROKEN'));
    const compile = (md: string) => {
      const at = md.split('\n').indexOf('BROKEN');
      if (at >= 0) throw new LessonFormatError(at + 1, 'Unknown block');
      return { blocks: [], headings: [], readingMinutes: 1 };
    };
    const errors = await errorsOf(dir, { compile });
    expect(errors).toEqual([{ file: '01-foundations/03-broken.md', line: 8, message: 'Unknown block' }]);
  });

  it('reports a missing folder and an empty folder', async () => {
    expect(await errorsOf('/no/such/folder')).toEqual([{ file: '/no/such/folder', message: 'Folder not found' }]);
    const empty = mkdtempSync(path.join(tmpdir(), 'tk-content-'));
    dirs.push(empty);
    expect(formatErrors(await errorsOf(empty))).toContain('No course found');
  });

  it('accepts CRLF files and a byte order mark', async () => {
    const dir = copyFixture();
    write(dir, '01-foundations/03-crlf.md', '﻿' + lesson().replace(/\n/g, '\r\n'));
    const res = await readContent(dir);
    expect(res.ok && res.courses[0]!.modules[0]!.lessons[2]).toMatchObject({
      slug: 'crlf',
      bodyMd: '# Title\n\nText.',
    });
  });
});

describe('readContent: review fixes', () => {
  it('reports a date-like number as a bad name, not as a million gaps', async () => {
    const dir = copyFixture();
    write(dir, '01-foundations/20260105-intro.md', lesson());
    write(dir, '2026-year/module.yaml', 'title: Y\n');
    const errors = await errorsOf(dir);
    expect(errors.length).toBeLessThan(5);
    expect(formatErrors(errors)).toContain('Lesson files are named NN-slug.md');
    expect(formatErrors(errors)).toContain('Module folders are named NN-slug');
  });

  it('skips folders without course.yaml when reading a folder of courses', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tk-content-'));
    dirs.push(root);
    cpSync(FIXTURE, path.join(root, 'a'), { recursive: true });
    write(root, 'assets/logo.txt', 'not a course');
    const res = await readContent(root);
    expect(res.ok && res.courses.map((c) => c.slug)).toEqual(['fixture-course']);
  });

  it('treats a blank summary like a missing one', async () => {
    const dir = copyFixture();
    write(dir, '02-storage/module.yaml', 'title: Storage\nsummary:\n');
    write(dir, '02-storage/01-indexes.md', lesson('summary:\n'));
    const res = await readContent(dir);
    expect(res.ok && res.courses[0]!.modules[1]!.summary).toBe('');
  });
});

describe('slug length', () => {
  it('accepts 100 characters and rejects 101, in front matter and in file names', async () => {
    const ok = 'a'.repeat(100);
    const bad = 'a'.repeat(101);
    const dir = copyFixture();
    write(dir, '02-storage/02-x.md', lesson(`slug: ${ok}\n`));
    expect((await readContent(dir)).ok).toBe(true);

    write(dir, '02-storage/02-x.md', lesson(`slug: ${bad}\n`));
    expect(formatErrors(await errorsOf(dir))).toContain('at most 100 characters');

    write(dir, '02-storage/02-x.md', lesson());
    write(dir, `02-storage/03-${bad}.md`, lesson());
    expect(formatErrors(await errorsOf(dir))).toContain('NN-slug.md');
  });
});

describe('published_at', () => {
  it('rejects a calendar day that does not exist instead of rolling it forward', async () => {
    const dir = copyFixture();
    write(dir, '02-storage/02-x.md', lesson('published_at: 2026-02-31\n'));
    expect(formatErrors(await errorsOf(dir))).toContain('must be an ISO date');
  });
});

describe('NUL characters', () => {
  it('are reported with their file', async () => {
    const dir = copyFixture();
    write(dir, '02-storage/02-x.md', lesson('summary: "a\\0b"\n'));
    expect(await errorsOf(dir)).toContainEqual(
      expect.objectContaining({ file: '02-storage/02-x.md', message: 'The NUL character is not allowed' }),
    );
  });

  it('in a lesson body are reported with their file', async () => {
    const dir = copyFixture();
    write(dir, '02-storage/02-y.md', lesson('', 'Text\0here.'));
    expect(await errorsOf(dir)).toContainEqual(expect.objectContaining({ file: '02-storage/02-y.md' }));
  });
});
