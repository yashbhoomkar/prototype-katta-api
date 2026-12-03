import { and, asc, desc, eq, getTableColumns, isNotNull, lte, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { courses } from './courseModel.js';
import { modules } from './moduleModel.js';
import type { Block, LessonHeading } from '../content/blocks.js';
import { SLUG_PATTERN } from './shared.js';

// Full-text search column. Postgres fills it from title (A), summary (B) and body (C); the app
// never writes it. The body of a lesson that is not free is left out, so search cannot be used to
// probe text the read API withholds; only the first 200,000 characters are indexed, which keeps a
// huge body from overflowing the 1 MB tsvector limit and failing the save. 'english' is spelled out because a generated column needs an immutable expression.
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
export const SEARCH_CONFIG = 'english';

// One article. The database is the source of truth for lesson text (decision 2026-12-02).
// URLs are flat: /courses/<course>/lessons/<lesson>, so the slug is unique within its course.
export const lessons = pgTable(
  'lessons',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    courseId: integer()
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    moduleId: integer().notNull(),
    position: integer().notNull(),
    slug: text().notNull(),
    title: text().notNull(),
    summary: text().notNull().default(''),
    isFree: boolean().notNull().default(true),
    // What the writer wrote.
    bodyMd: text().notNull().default(''),
    // The same text as blocks the website renders as components, compiled from body_md by
    // src/content/markdown.ts when the lesson is imported (the sample seed does it today; the importer is #24). Empty until then: the website falls
    // back to body_md.
    bodyBlocks: jsonb().$type<Block[]>().notNull().default([]),
    // Section headings, for an "on this page" list. Filled together with body_blocks.
    headings: jsonb().$type<LessonHeading[]>().notNull().default([]),
    readingMinutes: integer().notNull().default(0),
    searchVector: tsvector()
      .notNull()
      .generatedAlwaysAs(
        sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(summary, '')), 'B') || setweight(to_tsvector('english', case when is_free then left(coalesce(body_md, ''), 200000) else '' end), 'C')`,
      ),
    // Null means draft. Drafts and lessons scheduled for the future are never served.
    publishedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique('lessons_course_slug').on(t.courseId, t.slug),
    unique('lessons_module_position').on(t.moduleId, t.position),
    // The module must belong to the same course as the lesson.
    foreignKey({
      name: 'lessons_module_same_course',
      columns: [t.moduleId, t.courseId],
      foreignColumns: [modules.id, modules.courseId],
    }).onDelete('cascade'),
    index('lessons_course_published').on(t.courseId, t.publishedAt),
    // Serves "newest published lessons" (an index scan from the newest end). Drafts are not indexed.
    index('lessons_published_at')
      .on(t.publishedAt.desc(), t.id.desc())
      .where(sql`${t.publishedAt} is not null`),
    index('lessons_search').using('gin', t.searchVector),
    check('lessons_position_positive', sql`${t.position} >= 1`),
    check('lessons_reading_minutes', sql`${t.readingMinutes} >= 0`),
    check('lessons_slug_format', sql`${t.slug} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}`),
  ],
).enableRLS();

// Every saved version of a lesson, newest last. Content lives only in the database, so this
// is how an edit is undone.
export const lessonRevisions = pgTable(
  'lesson_revisions',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    lessonId: integer()
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    bodyMd: text().notNull(),
    // Who saved it, once sign-in exists.
    savedBy: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('lesson_revisions_lesson').on(t.lessonId, t.createdAt)],
).enableRLS();

// A lesson is visible once it has a publish time that is not in the future.
export const isPublished = () => and(isNotNull(lessons.publishedAt), lte(lessons.publishedAt, sql`now()`));

// Every column except the search vector, which is large and only the database uses.
const lessonColumns = Object.fromEntries(
  Object.entries(getTableColumns(lessons)).filter(([name]) => name !== 'searchVector'),
) as Omit<ReturnType<typeof getTableColumns<typeof lessons>>, 'searchVector'>;

export type Lesson = typeof lessons.$inferSelect;
export type NewLesson = typeof lessons.$inferInsert;

// A published lesson with its module and its neighbours in reading order (across modules).
// Undefined when the course or lesson does not exist or is not published.
export async function findPublishedLesson(db: Database, courseSlug: string, lessonSlug: string) {
  const order = await db
    .select({ id: lessons.id, slug: lessons.slug, title: lessons.title })
    .from(lessons)
    .innerJoin(courses, eq(lessons.courseId, courses.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(and(eq(courses.slug, courseSlug), isPublished()))
    .orderBy(asc(modules.position), asc(lessons.position));

  const at = order.findIndex((l) => l.slug === lessonSlug);
  if (at === -1) return undefined;

  const [row] = await db
    .select({ lesson: lessonColumns, module: { position: modules.position, slug: modules.slug, title: modules.title } })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(lessons.id, order[at]!.id))
    .limit(1);
  if (!row) return undefined;

  const link = (l: (typeof order)[number] | undefined) => (l ? { slug: l.slug, title: l.title } : null);
  return { ...row, previous: link(order[at - 1]), next: link(order[at + 1]) };
}

// Saved versions of a lesson, newest first.
export async function listLessonRevisions(db: Database, lessonId: number) {
  return db
    .select()
    .from(lessonRevisions)
    .where(eq(lessonRevisions.lessonId, lessonId))
    .orderBy(desc(lessonRevisions.createdAt), desc(lessonRevisions.id));
}

// The newest published lessons across all courses, each with its course. One query, served by the
// lessons_published_at index: the ORDER BY must match the index exactly (DESC NULLS LAST), or
// Postgres sorts every published lesson instead of reading `limit` index entries. `id` breaks ties.
export const latestLessonsQuery = (db: Database, limit: number) =>
  db
    .select({
      course: { slug: courses.slug, title: courses.title },
      lesson: {
        slug: lessons.slug,
        title: lessons.title,
        summary: lessons.summary,
        readingMinutes: lessons.readingMinutes,
        publishedAt: lessons.publishedAt,
      },
    })
    .from(lessons)
    .innerJoin(courses, eq(lessons.courseId, courses.id))
    .where(isPublished())
    .orderBy(sql`${lessons.publishedAt} desc nulls last`, sql`${lessons.id} desc nulls last`)
    .limit(limit);

export const SEARCH_LIMIT = 20;
// A snippet is cut from the start of the body only: ts_headline reads all the text it is given, and
// a long lesson would make every search slow. Matches deeper in the body still count for ranking.
const HEADLINE_CHARS = 10_000;
// ts_headline wraps matches in these; the controller escapes the text and turns them into <mark>.
export const MARK_START = '\u0002';
export const MARK_END = '\u0003';

// Published lessons matching a web-style search ("quoted phrase", -excluded, or), best first.
// Ranking runs in the subquery over the index; ts_headline, the costly part, runs only on the
// final rows. One query, no per-lesson lookups.
export async function searchPublishedLessons(db: Database, q: string) {
  const query = sql`websearch_to_tsquery(${sql.raw(`'${SEARCH_CONFIG}'`)}, ${q})`;
  const ranked = db
    .select({
      courseSlug: sql<string>`${courses.slug}`.as('course_slug'),
      lessonSlug: sql<string>`${lessons.slug}`.as('lesson_slug'),
      title: sql<string>`${lessons.title}`.as('title'),
      // A lesson that is not free never has its body quoted: the read API withholds it too.
      // The two control characters are the highlight markers below, so they are removed first.
      text: sql<string>`translate(case when ${lessons.isFree} then coalesce(nullif(left(${lessons.bodyMd}, ${HEADLINE_CHARS}), ''), ${lessons.summary}) else ${lessons.summary} end, chr(2) || chr(3), '')`.as(
        'text',
      ),
      rank: sql<number>`ts_rank(${lessons.searchVector}, ${query})`.as('rank'),
      coursePosition: sql<number>`${courses.position}`.as('course_position'),
      lessonId: sql<number>`${lessons.id}`.as('lesson_id'),
    })
    .from(lessons)
    .innerJoin(courses, eq(courses.id, lessons.courseId))
    .where(
      and(
        sql`${lessons.searchVector} @@ ${query}`,
        // A query of only excluded words (-foo) matches everything with rank 0: that is no match.
        sql`ts_rank(${lessons.searchVector}, ${query}) > 0`,
        isPublished(),
      ),
    )
    .orderBy(sql`rank desc`, asc(courses.position), asc(lessons.id))
    .limit(SEARCH_LIMIT)
    .as('ranked');
  return db
    .select({
      courseSlug: ranked.courseSlug,
      lessonSlug: ranked.lessonSlug,
      title: ranked.title,
      snippet: sql<string>`ts_headline(${sql.raw(`'${SEARCH_CONFIG}'`)}, ${ranked.text}, ${query}, ${sql.raw(
        `'StartSel=${MARK_START}, StopSel=${MARK_END}, MaxFragments=1, MinWords=12, MaxWords=30'`,
      )})`,
    })
    .from(ranked)
    .orderBy(sql`${ranked.rank} desc`, ranked.coursePosition, ranked.lessonId);
}

// Every course that has a published lesson, with its published lessons in reading order, from one
// query. A course's updatedAt is the latest change to it or to any of its lessons.
export async function listSitemap(db: Database) {
  const rows = await db
    .select({
      course: courses.slug,
      courseUpdatedAt: courses.updatedAt,
      lesson: lessons.slug,
      lessonUpdatedAt: lessons.updatedAt,
    })
    .from(lessons)
    .innerJoin(courses, eq(courses.id, lessons.courseId))
    .innerJoin(modules, eq(modules.id, lessons.moduleId))
    .where(isPublished())
    .orderBy(asc(courses.position), asc(courses.title), asc(courses.id), asc(modules.position), asc(lessons.position));

  const result: { slug: string; updatedAt: Date; lessons: { slug: string; updatedAt: Date }[] }[] = [];
  for (const r of rows) {
    let course = result.at(-1);
    if (course?.slug !== r.course) {
      course = { slug: r.course, updatedAt: r.courseUpdatedAt, lessons: [] };
      result.push(course);
    }
    course.lessons.push({ slug: r.lesson, updatedAt: r.lessonUpdatedAt });
    if (r.lessonUpdatedAt > course.updatedAt) course.updatedAt = r.lessonUpdatedAt;
  }
  return result;
}
