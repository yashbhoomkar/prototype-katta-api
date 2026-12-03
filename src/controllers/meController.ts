import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { listCourseProgress, progressStatus, setLessonProgress } from '../models/progressModel.js';
import { deleteUser } from '../models/userModel.js';
import { SLUG_PATTERN } from '../models/shared.js';
import { AppError } from '../utils/AppError.js';
import { clearSessionCookie } from '../utils/cookies.js';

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

// DELETE /v1/me: delete the account and everything tied to it. noStore is already set on /v1/me.
export const deleteMe = (ctx: AppContext) => async (req: Request, res: Response) => {
  // Already gone (a parallel delete, e.g. a second tab): the session no longer exists, so 401 like any later call.
  const deleted = await deleteUser(ctx.db.db, req.user!.id);
  // Drop a refreshed-cookie header loadSession may have set, so the response carries one clear header.
  // Also when we lost the race, so that browser is left signed out too.
  res.removeHeader('Set-Cookie');
  clearSessionCookie(res);
  if (!deleted) throw AppError.unauthorized();
  res.status(204).end();
};
