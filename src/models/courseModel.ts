import { and, asc, count, eq, sql } from 'drizzle-orm';
import { check, integer, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { isPublished, lessons } from './lessonModel.js';
import { SLUG_PATTERN } from './shared.js';

export const courseStatus = pgEnum('course_status', ['open', 'coming_soon']);

// A course, e.g. "System Design". Holds numbered modules, which hold lessons.
export const courses = pgTable(
  'courses',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    slug: text().notNull().unique(),
    title: text().notNull(),
    summary: text().notNull().default(''),
    status: courseStatus().notNull().default('coming_soon'),
    position: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [check('courses_slug_format', sql`${t.slug} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}`)],
).enableRLS();

export type Course = typeof courses.$inferSelect;
export type NewCourse = typeof courses.$inferInsert;

// Every course in display order, with how many lessons are published in each.
export async function listCourses(db: Database) {
  return db
    .select({
      slug: courses.slug,
      title: courses.title,
      summary: courses.summary,
      status: courses.status,
      lessonCount: count(lessons.id),
    })
    .from(courses)
    .leftJoin(lessons, and(eq(lessons.courseId, courses.id), isPublished()))
    .groupBy(courses.id)
    .orderBy(asc(courses.position), asc(courses.title));
}

export async function findCourseBySlug(db: Database, slug: string): Promise<Course | undefined> {
  const [row] = await db.select().from(courses).where(eq(courses.slug, slug)).limit(1);
  return row;
}
