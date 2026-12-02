import type { Request, Response } from 'express';
import type { AppContext } from '../app.js';
import { listCourses } from '../models/courseModel.js';
import { findCourseContents } from '../models/moduleModel.js';
import { AppError } from '../utils/AppError.js';
import { sendCacheable } from '../utils/cache.js';
import { parseCourseParams } from '../utils/slug.js';

// GET /v1/courses: every course in display order, with its published lesson count.
export const getCourses = (ctx: AppContext) => async (_req: Request, res: Response) => {
  const rows = await listCourses(ctx.db.db);
  sendCacheable(res, {
    courses: rows.map((c) => ({
      slug: c.slug,
      title: c.title,
      summary: c.summary,
      status: c.status,
      lessonCount: c.lessonCount,
    })),
  });
};

// GET /v1/courses/:course: the course with its modules and published lessons, in reading order.
export const getCourse = (ctx: AppContext) => async (req: Request, res: Response) => {
  const { course } = parseCourseParams(req);
  const contents = await findCourseContents(ctx.db.db, course);
  if (!contents) throw AppError.notFound('Course not found');
  sendCacheable(res, {
    course: {
      slug: contents.course.slug,
      title: contents.course.title,
      summary: contents.course.summary,
      status: contents.course.status,
    },
    modules: contents.modules.map((m) => ({
      position: m.position,
      slug: m.slug,
      title: m.title,
      summary: m.summary,
      lessons: m.lessons.map((l) => ({
        slug: l.slug,
        title: l.title,
        summary: l.summary,
        isFree: l.isFree,
        readingMinutes: l.readingMinutes,
      })),
    })),
  });
};
