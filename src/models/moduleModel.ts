import { asc, eq, sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { courses, findCourseBySlug } from './courseModel.js';
import { isPublished, lessons } from './lessonModel.js';
import { SLUG_PATTERN } from './shared.js';

// A numbered part of a course ("01 Foundations"). Not part of any URL, so modules can be
// renamed or reordered without breaking links.
export const modules = pgTable(
  'modules',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    courseId: integer()
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    slug: text().notNull(),
    title: text().notNull(),
    summary: text().notNull().default(''),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique('modules_course_position').on(t.courseId, t.position),
    unique('modules_course_slug').on(t.courseId, t.slug),
    // Lets lessons check that their module belongs to the same course.
    unique('modules_id_course').on(t.id, t.courseId),
    check('modules_position_positive', sql`${t.position} >= 1`),
    check('modules_slug_format', sql`${t.slug} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}`),
  ],
).enableRLS();

export type Module = typeof modules.$inferSelect;
export type NewModule = typeof modules.$inferInsert;

// The table of contents of a course: its modules in order, each with its published lessons in order.
// Modules with no published lesson are left out. Undefined when the course does not exist.
export async function findCourseContents(db: Database, courseSlug: string) {
  const course = await findCourseBySlug(db, courseSlug);
  if (!course) return undefined;

  const rows = await db
    .select({
      moduleId: modules.id,
      modulePosition: modules.position,
      moduleSlug: modules.slug,
      moduleTitle: modules.title,
      moduleSummary: modules.summary,
      slug: lessons.slug,
      title: lessons.title,
      summary: lessons.summary,
      isFree: lessons.isFree,
      readingMinutes: lessons.readingMinutes,
    })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(sql`${lessons.courseId} = ${course.id} and ${isPublished()}`)
    .orderBy(asc(modules.position), asc(lessons.position));

  const byModule = new Map<
    number,
    {
      position: number;
      slug: string;
      title: string;
      summary: string;
      lessons: { slug: string; title: string; summary: string; isFree: boolean; readingMinutes: number }[];
    }
  >();
  for (const r of rows) {
    let m = byModule.get(r.moduleId);
    if (!m) {
      m = {
        position: r.modulePosition,
        slug: r.moduleSlug,
        title: r.moduleTitle,
        summary: r.moduleSummary,
        lessons: [],
      };
      byModule.set(r.moduleId, m);
    }
    m.lessons.push({
      slug: r.slug,
      title: r.title,
      summary: r.summary,
      isFree: r.isFree,
      readingMinutes: r.readingMinutes,
    });
  }

  return {
    course: { slug: course.slug, title: course.title, summary: course.summary, status: course.status },
    modules: [...byModule.values()],
  };
}
