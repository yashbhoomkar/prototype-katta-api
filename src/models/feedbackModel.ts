import { and, count, desc, eq, gte, sql } from 'drizzle-orm';
import { check, date, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import type { Database } from '../db/index.js';
import { courses } from './courseModel.js';
import { isPublished, lessons } from './lessonModel.js';

export const FEEDBACK_KINDS = ['mistake', 'unclear', 'helpful'] as const;
export const feedbackKind = pgEnum('feedback_kind', FEEDBACK_KINDS);
export const MESSAGE_MAX = 1000;

// What readers send about a lesson, with no sign-in. The sender's IP is never stored: ipHash is
// HMAC(FEEDBACK_SALT, UTC day + IP), so it can only match two sends from the same place on the
// same day, and cannot be traced back once the salt is kept secret.
export const lessonFeedback = pgTable(
  'lesson_feedback',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    lessonId: integer()
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    kind: feedbackKind().notNull(),
    message: text(),
    // The section of the lesson the reader meant, as the website reports it (not checked here).
    headingId: text(),
    ipHash: text().notNull(),
    day: date().notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('lesson_feedback_created').on(t.createdAt),
    index('lesson_feedback_lesson').on(t.lessonId), // for the cascade when a lesson is deleted
    // One "helpful" vote per sender per lesson per day. Reports are not de-duplicated: a reader
    // may find two different mistakes; the per-IP request limit bounds the volume.
    uniqueIndex('lesson_feedback_one_vote_a_day')
      .on(t.lessonId, t.ipHash, t.day)
      .where(sql`${t.kind} = 'helpful'`),
    check('lesson_feedback_message_length', sql`char_length(${t.message}) <= ${sql.raw(String(MESSAGE_MAX))}`),
    check('lesson_feedback_heading_length', sql`char_length(${t.headingId}) <= 100`),
  ],
).enableRLS();

export interface NewFeedback {
  courseSlug: string;
  lessonSlug: string;
  kind: (typeof FEEDBACK_KINDS)[number];
  message?: string | undefined;
  headingId?: string | undefined;
  ipHash: string;
  // The UTC day the hash was made for (YYYY-MM-DD), so the stored day and the hash always agree.
  day: string;
}

// Stores one piece of feedback for a published lesson: one statement, the lesson is looked up by
// its slugs inside the insert. Returns false when there is no such published lesson.
// A repeated "helpful" vote the same day is dropped silently and still counts as stored.
export async function addFeedback(db: Database, f: NewFeedback): Promise<boolean> {
  const target = db
    .select({ id: lessons.id })
    .from(lessons)
    .innerJoin(courses, eq(courses.id, lessons.courseId))
    .where(and(eq(courses.slug, f.courseSlug), eq(lessons.slug, f.lessonSlug), isPublished()))
    .limit(1);
  const res = await db.execute(sql`
    insert into lesson_feedback (lesson_id, kind, message, heading_id, ip_hash, day)
    select t.id, ${f.kind}::feedback_kind, ${f.message ?? null}, ${f.headingId ?? null}, ${f.ipHash},
           ${f.day}::date
    from (${target}) t
    on conflict do nothing`);
  if ((res.rowCount ?? 0) > 0) return true;
  // Nothing inserted: either no such lesson or a repeated vote. Tell them apart (rare path).
  const [row] = await target;
  return row !== undefined;
}

// Feedback from the last `days` days: counts per lesson and kind, then the newest messages.
export async function recentFeedback(db: Database, days: number, messageLimit: number) {
  const since = sql`now() - make_interval(days => ${days})`;
  const perLesson = await db
    .select({
      course: courses.slug,
      lesson: lessons.slug,
      kind: lessonFeedback.kind,
      total: count(),
    })
    .from(lessonFeedback)
    .innerJoin(lessons, eq(lessons.id, lessonFeedback.lessonId))
    .innerJoin(courses, eq(courses.id, lessons.courseId))
    .where(gte(lessonFeedback.createdAt, since))
    .groupBy(courses.slug, lessons.slug, lessonFeedback.kind)
    .orderBy(desc(count()), courses.slug, lessons.slug);
  const messages = await db
    .select({
      createdAt: lessonFeedback.createdAt,
      course: courses.slug,
      lesson: lessons.slug,
      kind: lessonFeedback.kind,
      headingId: lessonFeedback.headingId,
      message: lessonFeedback.message,
    })
    .from(lessonFeedback)
    .innerJoin(lessons, eq(lessons.id, lessonFeedback.lessonId))
    .innerJoin(courses, eq(courses.id, lessons.courseId))
    .where(and(gte(lessonFeedback.createdAt, since), sql`${lessonFeedback.message} is not null`))
    .orderBy(desc(lessonFeedback.createdAt))
    .limit(messageLimit);
  return { perLesson, messages };
}
