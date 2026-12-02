import { and, asc, desc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import {
  boolean,
  check,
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
import { SLUG_PATTERN } from './shared.js';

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
    // The same text as blocks the website renders as components. Nothing fills it yet: the
    // Markdown-to-blocks step comes with lesson writing (#13); until then serve body_md.
    bodyBlocks: jsonb().notNull().default([]),
    // Section headings, for an "on this page" list.
    headings: jsonb().notNull().default([]),
    readingMinutes: integer().notNull().default(0),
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
    .select({ lesson: lessons, module: { position: modules.position, slug: modules.slug, title: modules.title } })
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
