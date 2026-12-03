import type { Request, Response } from 'express';
import type { AppContext } from '../app.js';
import { z } from 'zod';
import { findPublishedLesson, latestLessonsQuery } from '../models/lessonModel.js';
import { AppError } from '../utils/AppError.js';
import { sendCacheable } from '../utils/cache.js';
import { parseLessonParams } from '../utils/slug.js';

// GET /v1/courses/:course/lessons/:lesson: one published lesson with its module and neighbours.
export const getLesson = (ctx: AppContext) => async (req: Request, res: Response) => {
  const { course, lesson: lessonSlug } = parseLessonParams(req);
  const found = await findPublishedLesson(ctx.db.db, course, lessonSlug);
  if (!found) throw AppError.notFound('Lesson not found');
  const { lesson, module, previous, next } = found;
  // No sign-in or payments yet, so a lesson that isn't free is listed but its text is never sent.
  // That also keeps paid text out of the shared (CDN) cache.
  const locked = !lesson.isFree;
  sendCacheable(res, {
    course,
    module: { position: module.position, slug: module.slug, title: module.title },
    lesson: {
      slug: lesson.slug,
      title: lesson.title,
      summary: lesson.summary,
      isFree: lesson.isFree,
      locked,
      readingMinutes: lesson.readingMinutes,
      headings: lesson.headings,
      // The same text twice: `blocks` is what the website renders, compiled when the lesson was
      // imported; it is empty until then and the website falls back to `body` (Markdown).
      body: locked ? null : lesson.bodyMd,
      blocks: locked ? [] : lesson.bodyBlocks,
      publishedAt: lesson.publishedAt,
      updatedAt: lesson.updatedAt,
    },
    previous,
    next,
  });
};

// Digits only: z.coerce would also accept '1e1', '0x10' or ' 5 ', each a different cache key for the same data.
const latestQuery = z.object({
  limit: z
    .string()
    .regex(/^[1-9]\d?$/) // 1-99, no leading zero: one spelling per value
    .transform(Number)
    .pipe(z.number().int().min(1).max(50))
    .default(10),
});

// GET /v1/lessons/latest?limit=: newest published lessons across courses (1-50, default 10).
export const getLatestLessons = (ctx: AppContext) => async (req: Request, res: Response) => {
  const { limit } = latestQuery.parse(req.query);
  sendCacheable(res, { lessons: await latestLessonsQuery(ctx.db.db, limit) });
};
