import { randomBytes } from 'node:crypto';
import type { CourseInput } from './readCourse.js';

// Turns validated, compiled courses into one plain SQL script that does what a direct import
// does. It runs in a single transaction and is safe to run again. It works pasted into the
// Supabase SQL editor or sent through an MCP execute_sql call: no psql meta-commands, no ids
// (courses and modules are found by slug and position inside the SQL), and no parameters.
//
// How it stays correct:
//   - Text is dollar-quoted with a random tag that is checked not to occur in the text, so no
//     lesson body can end the quote early. Numbers and booleans are checked before they are printed.
//   - Rows are first staged in two temporary tables (dropped at COMMIT), then written with
//     INSERT ... ON CONFLICT DO UPDATE ... WHERE <row> IS DISTINCT FROM <new row>, so an unchanged
//     row is not touched, not even its updated_at.
//   - A revision is written in the same statement as the lesson upsert, from the rows as they were
//     before it, only for a new lesson or one whose title or body differs.
//   - Nothing is deleted. A lesson in the database but not in the folder stays; if it sits where a
//     folder lesson belongs it is moved to the end of its module.
// If any statement fails the transaction is never committed (COMMIT of an aborted transaction
// rolls back), so the database is left as it was.

export interface EmitOptions {
  // Makes the quoting tag. Tests inject one to force a collision; it must return `[a-z][a-z0-9_]*`.
  randomTag?: () => string;
}

const PARK_BASE = 1_000_000; // same value the direct importer uses
const BATCH = 50; // staged rows per INSERT, to keep each statement a sane size
const TAG = /^[a-z][a-z0-9_]*$/;
const defaultTag = () => `t${randomBytes(8).toString('hex')}`;

export function dollarQuote(text: string, nextTag: () => string = defaultTag): string {
  if (text.includes('\0')) throw new Error('Text contains a NUL character, which Postgres cannot store');
  for (let attempt = 0; attempt < 100; attempt++) {
    const tag = nextTag();
    if (!TAG.test(tag)) throw new Error(`Invalid quote tag "${tag}"`);
    const delimiter = `$${tag}$`;
    // The closing delimiter must be the first one after the text. Searching text + delimiter also
    // catches a text that ends in the start of the delimiter ("$tag" + "$" would close early).
    if ((text + delimiter).indexOf(delimiter) === text.length) return `${delimiter}${text}${delimiter}`;
  }
  throw new Error('Could not find a quote tag that is absent from the text');
}

function integer(n: number): string {
  if (!Number.isSafeInteger(n)) throw new Error(`Not an integer: ${n}`);
  return String(n);
}

export function emitSql(courses: CourseInput[], options: EmitOptions = {}): string {
  const q = (text: string) => dollarQuote(text, options.randomTag);
  const out: string[] = [];
  const stmt = (...lines: string[]) => out.push(lines.join('\n') + ';');
  const staged = (table: string, columns: string, rows: string[]) => {
    for (let i = 0; i < rows.length; i += BATCH) {
      stmt(`INSERT INTO ${table} (${columns}) VALUES`, rows.slice(i, i + BATCH).join(',\n'));
    }
  };

  const moduleCount = courses.reduce((n, c) => n + c.modules.length, 0);
  const lessonCount = courses.reduce((n, c) => n + c.modules.reduce((m, mod) => m + mod.lessons.length, 0), 0);
  out.push(
    '-- Tech Katta content import. Plain SQL, one transaction, safe to run again (unchanged rows are not touched).',
    '-- Running it makes the database match this folder for every course, module and lesson field it sets; edits made',
    '-- in the database to those fields are overwritten. An empty published_at in the folder leaves the stored one alone.',
    `-- Courses: ${courses.map((c) => c.slug).join(', ')}`,
    `-- ${courses.length} course(s), ${moduleCount} module(s), ${lessonCount} lesson(s). Nothing is deleted.`,
    'BEGIN;',
  );

  // Two imports of the same course take turns (same key as the direct importer).
  for (const c of courses) stmt(`SELECT pg_advisory_xact_lock(hashtextextended(${q(`content-import:${c.slug}`)}, 0))`);

  stmt(
    'CREATE TEMP TABLE tk_import_modules (',
    '  course_slug text NOT NULL, position integer NOT NULL, slug text NOT NULL, title text NOT NULL, summary text NOT NULL',
    ') ON COMMIT DROP',
  );
  stmt(
    'CREATE TEMP TABLE tk_import_lessons (',
    '  course_slug text NOT NULL, module_position integer NOT NULL, position integer NOT NULL, slug text NOT NULL,',
    '  title text NOT NULL, summary text NOT NULL, is_free boolean NOT NULL, body_md text NOT NULL,',
    '  body_blocks jsonb NOT NULL, headings jsonb NOT NULL, reading_minutes integer NOT NULL, published_at timestamptz',
    ') ON COMMIT DROP',
  );

  // 1. Courses.
  stmt(
    'INSERT INTO public.courses (slug, title, summary, status, position) VALUES',
    courses
      .map(
        (c) =>
          `(${q(c.slug)}, ${q(c.title)}, ${q(c.summary)}, ${q(c.status)}::public.course_status, ${integer(c.position)})`,
      )
      .join(',\n'),
    'ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title, summary = EXCLUDED.summary, status = EXCLUDED.status,',
    '  position = EXCLUDED.position, updated_at = now()',
    'WHERE (courses.title, courses.summary, courses.status, courses.position)',
    '  IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.summary, EXCLUDED.status, EXCLUDED.position)',
  );

  // 2. Stage the folder's modules and lessons.
  staged(
    'tk_import_modules',
    'course_slug, position, slug, title, summary',
    courses.flatMap((c) =>
      c.modules.map((m) => `(${q(c.slug)}, ${integer(m.position)}, ${q(m.slug)}, ${q(m.title)}, ${q(m.summary)})`),
    ),
  );
  staged(
    'tk_import_lessons',
    'course_slug, module_position, position, slug, title, summary, is_free, body_md, body_blocks, headings, reading_minutes, published_at',
    courses.flatMap((c) =>
      c.modules.flatMap((m) =>
        m.lessons.map((l) => {
          if (typeof l.isFree !== 'boolean') throw new Error(`is_free is not a boolean in ${l.file}`);
          if (l.publishedAt && Number.isNaN(l.publishedAt.getTime())) throw new Error(`Bad published_at in ${l.file}`);
          return `(${q(c.slug)}, ${integer(m.position)}, ${integer(l.position)}, ${q(l.slug)}, ${q(l.title)}, ${q(l.summary)}, ${l.isFree}, ${q(l.bodyMd)}, ${q(JSON.stringify(l.blocks))}::jsonb, ${q(JSON.stringify(l.headings))}::jsonb, ${integer(l.readingMinutes)}, ${l.publishedAt ? `${q(l.publishedAt.toISOString())}::timestamptz` : 'NULL'})`;
        }),
      ),
    ),
  );

  // 3. Modules are matched by position. One whose slug changes first gets a placeholder slug, so
  // two modules can swap slugs without tripping the unique (course, slug) constraint.
  stmt(
    "UPDATE public.modules SET slug = 'import-tmp-' || modules.id",
    'FROM tk_import_modules s JOIN public.courses c ON c.slug = s.course_slug',
    'WHERE modules.course_id = c.id AND modules.position = s.position AND modules.slug <> s.slug',
  );
  stmt(
    'INSERT INTO public.modules (course_id, position, slug, title, summary)',
    'SELECT c.id, s.position, s.slug, s.title, s.summary FROM tk_import_modules s JOIN public.courses c ON c.slug = s.course_slug',
    'ON CONFLICT (course_id, position) DO UPDATE SET slug = EXCLUDED.slug, title = EXCLUDED.title,',
    '  summary = EXCLUDED.summary, updated_at = now()',
    'WHERE (modules.slug, modules.title, modules.summary) IS DISTINCT FROM (EXCLUDED.slug, EXCLUDED.title, EXCLUDED.summary)',
  );

  // 4. Make room for lessons. (a) A lesson in the database but not in the folder that sits where a
  // folder lesson belongs moves to the end of its module. (b) A folder lesson that changes slot is
  // parked at a position no real lesson uses; the upsert below puts it in its place.
  stmt(
    'WITH slot AS (',
    '  SELECT m.id AS module_id, m.course_id, m.position AS module_position,',
    '    greatest(',
    '      coalesce((SELECT max(l.position) FROM public.lessons l WHERE l.module_id = m.id), 0),',
    '      coalesce((SELECT max(t.position) FROM tk_import_lessons t JOIN public.courses c ON c.slug = t.course_slug',
    '                WHERE c.id = m.course_id AND t.module_position = m.position), 0)',
    '    ) AS highest',
    '  FROM public.modules m',
    '), blocker AS (',
    '  SELECT l.id, l.module_id, l.position, slot.highest',
    '  FROM public.lessons l',
    '  JOIN slot ON slot.module_id = l.module_id',
    '  JOIN public.courses c ON c.id = l.course_id',
    '  JOIN tk_import_lessons s ON s.course_slug = c.slug AND s.module_position = slot.module_position AND s.position = l.position',
    '  WHERE NOT EXISTS (SELECT 1 FROM tk_import_lessons t WHERE t.course_slug = c.slug AND t.slug = l.slug)',
    ')',
    'UPDATE public.lessons SET position = b.highest + b.rank, updated_at = now()',
    'FROM (SELECT blocker.*, row_number() OVER (PARTITION BY module_id ORDER BY position, id) AS rank FROM blocker) b',
    'WHERE lessons.id = b.id',
  );
  stmt(
    `UPDATE public.lessons SET position = ${PARK_BASE} + lessons.id, updated_at = now()`,
    'FROM tk_import_lessons s',
    'JOIN public.courses c ON c.slug = s.course_slug',
    'JOIN public.modules m ON m.course_id = c.id AND m.position = s.module_position',
    'WHERE lessons.course_id = c.id AND lessons.slug = s.slug',
    '  AND (lessons.module_id <> m.id OR lessons.position <> s.position)',
  );

  // 5. Lessons are matched by (course, slug). The revision comes from the same statement: `before`
  // is the table as it was, so a revision is written only for a new lesson or a changed title/body.
  stmt(
    'WITH before AS (',
    '  SELECT l.id, l.title, l.body_md FROM public.lessons l',
    '  WHERE l.course_id IN (SELECT c.id FROM public.courses c JOIN tk_import_lessons s ON s.course_slug = c.slug)',
    '), written AS (',
    '  INSERT INTO public.lessons (course_id, module_id, position, slug, title, summary, is_free, body_md, body_blocks,',
    '    headings, reading_minutes, published_at)',
    '  SELECT c.id, m.id, s.position, s.slug, s.title, s.summary, s.is_free, s.body_md, s.body_blocks, s.headings,',
    '    s.reading_minutes, s.published_at',
    '  FROM tk_import_lessons s',
    '  JOIN public.courses c ON c.slug = s.course_slug',
    '  JOIN public.modules m ON m.course_id = c.id AND m.position = s.module_position',
    '  ON CONFLICT (course_id, slug) DO UPDATE SET module_id = EXCLUDED.module_id, position = EXCLUDED.position,',
    '    title = EXCLUDED.title, summary = EXCLUDED.summary, is_free = EXCLUDED.is_free, body_md = EXCLUDED.body_md,',
    '    body_blocks = EXCLUDED.body_blocks, headings = EXCLUDED.headings, reading_minutes = EXCLUDED.reading_minutes,',
    '    published_at = coalesce(EXCLUDED.published_at, lessons.published_at), updated_at = now()',
    '  WHERE (lessons.module_id, lessons.position, lessons.title, lessons.summary, lessons.is_free, lessons.body_md,',
    '         lessons.body_blocks, lessons.headings, lessons.reading_minutes, lessons.published_at)',
    '    IS DISTINCT FROM (EXCLUDED.module_id, EXCLUDED.position, EXCLUDED.title, EXCLUDED.summary, EXCLUDED.is_free,',
    '         EXCLUDED.body_md, EXCLUDED.body_blocks, EXCLUDED.headings, EXCLUDED.reading_minutes,',
    '         coalesce(EXCLUDED.published_at, lessons.published_at))',
    '  RETURNING id, title, body_md',
    ')',
    'INSERT INTO public.lesson_revisions (lesson_id, title, body_md, saved_by)',
    "SELECT w.id, w.title, w.body_md, 'import'",
    'FROM written w LEFT JOIN before b ON b.id = w.id',
    'WHERE b.id IS NULL OR (b.title, b.body_md) IS DISTINCT FROM (w.title, w.body_md)',
  );

  // Lessons the database has but the folder does not are kept (never deleted). List them, so a
  // renamed lesson file that left its old row behind does not go unnoticed.
  stmt(
    'SELECT c.slug AS course, l.slug AS kept_lesson_not_in_folder, l.position, (l.published_at IS NOT NULL) AS has_publish_date',
    'FROM public.lessons l JOIN public.courses c ON c.id = l.course_id',
    'WHERE c.slug IN (SELECT DISTINCT course_slug FROM tk_import_lessons)',
    '  AND NOT EXISTS (SELECT 1 FROM tk_import_lessons t WHERE t.course_slug = c.slug AND t.slug = l.slug)',
    'ORDER BY c.slug, l.position',
  );
  out.push('COMMIT;', '');
  return out.join('\n\n');
}
