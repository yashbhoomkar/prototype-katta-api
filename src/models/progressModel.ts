import { sql, type SQL } from 'drizzle-orm';
import { index, integer, pgEnum, pgTable, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { courses } from './courseModel.js';
import { isPublished, lessons } from './lessonModel.js';
import { users } from './userModel.js';

export const progressStatus = pgEnum('progress_status', ['started', 'completed']);
export type ProgressStatus = (typeof progressStatus.enumValues)[number];

// Where a reader is in each lesson. Only lessons they touched have a row.
export const lessonProgress = pgTable(
  'lesson_progress',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer()
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    status: progressStatus().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // The primary key serves a reader's lookups; the second index serves deleting a lesson (cascade).
  (t) => [primaryKey({ columns: [t.userId, t.lessonId] }), index('lesson_progress_lesson').on(t.lessonId)],
).enableRLS();

const iso = (col: SQL) => sql`to_char(${col} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Progress in one course, in one query. Raw queries return timestamps as text, so Postgres writes the
// ISO 8601 form itself (UTC, milliseconds), like every other timestamp in the API.
export async function listCourseProgress(db: Database, userId: string, courseSlug: string) {
  const res = await db.execute<{ lesson: string; status: ProgressStatus; updated_at: string }>(sql`
    select ${lessons.slug} as lesson, ${lessonProgress.status}, ${iso(sql`${lessonProgress.updatedAt}`)} as updated_at
    from ${lessonProgress}
    join ${lessons} on ${lessons.id} = ${lessonProgress.lessonId}
    join ${courses} on ${courses.id} = ${lessons.courseId}
    where ${lessonProgress.userId} = ${userId} and ${courses.slug} = ${courseSlug}
    order by ${lessons.slug}`);
  return res.rows.map((r) => ({ lesson: r.lesson, status: r.status, updatedAt: r.updated_at }));
}

// Marks a published lesson started or completed, looking it up by slugs inside the same statement.
// Returns undefined when the course or lesson does not exist or is not published.
export async function setLessonProgress(
  db: Database,
  userId: string,
  courseSlug: string,
  lessonSlug: string,
  status: ProgressStatus,
) {
  const res = await db.execute<{ status: ProgressStatus; updated_at: string }>(sql`
    insert into ${lessonProgress} (user_id, lesson_id, status, updated_at)
    select ${userId}::uuid, ${lessons.id}, ${status}::progress_status, now()
    from ${lessons} join ${courses} on ${courses.id} = ${lessons.courseId}
    where ${courses.slug} = ${courseSlug} and ${lessons.slug} = ${lessonSlug} and ${isPublished()}
    on conflict (user_id, lesson_id)
    do update set status = excluded.status, updated_at = excluded.updated_at
    returning status, ${iso(sql.raw('updated_at'))} as updated_at`);
  const row = res.rows[0];
  return row && { lesson: lessonSlug, status: row.status, updatedAt: row.updated_at };
}
