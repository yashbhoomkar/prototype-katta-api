import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { listCourseProgress, progressStatus, setLessonProgress } from '../models/progressModel.js';
import { SLUG_PATTERN } from '../models/shared.js';
import { AppError } from '../utils/AppError.js';

const slug = z.string().regex(new RegExp(SLUG_PATTERN)).max(100);

// GET /v1/me: the signed-in user (requireAuth has already answered 401 otherwise).
export const me = () => (req: Request, res: Response) => {
  res.json({ user: req.user });
};

// GET /v1/me/progress?course=<slug>
export const getProgress = (ctx: AppContext) => async (req: Request, res: Response) => {
  const course = slug.parse(req.query.course);
  res.json({ course, lessons: await listCourseProgress(ctx.db.db, req.user!.id, course) });
};

// PUT /v1/me/progress/:course/:lesson  { status }
export const putProgress = (ctx: AppContext) => async (req: Request, res: Response) => {
  const { course, lesson } = z.object({ course: slug, lesson: slug }).parse(req.params);
  const { status } = z.object({ status: z.enum(progressStatus.enumValues) }).parse(req.body);
  const saved = await setLessonProgress(ctx.db.db, req.user!.id, course, lesson, status);
  if (!saved) throw AppError.notFound('Lesson not found');
  res.json(saved);
};
