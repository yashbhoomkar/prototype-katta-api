import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { addFeedback, FEEDBACK_KINDS, MESSAGE_MAX } from '../models/feedbackModel.js';
import { SLUG_PATTERN } from '../models/shared.js';
import { AppError } from '../utils/AppError.js';
import { dailyIpHash, senderKey } from '../utils/ipHash.js';

const slug = z.string().max(100).regex(new RegExp(SLUG_PATTERN));

// Postgres text cannot hold NUL: answer 400 rather than fail in the insert.
const noNul = (s: string) => !s.includes('\0');

const body = z.strictObject({
  courseSlug: slug,
  lessonSlug: slug,
  kind: z.enum(FEEDBACK_KINDS),
  message: z.string().trim().max(MESSAGE_MAX).refine(noNul).optional(),
  headingId: z.string().trim().max(100).refine(noNul).optional(),
  // Honeypot: hidden in the form, so only a bot fills it in.
  website: z.string().optional(),
});

// POST /v1/feedback: 202 with no body. Never cached.
export const postFeedback = (ctx: AppContext) => async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  const salt = ctx.env.FEEDBACK_SALT;
  if (!salt) throw new AppError(503, 'feedback_unavailable', 'Feedback is not available right now');

  const parsed = body.safeParse(req.body);
  if (!parsed.success) throw AppError.badRequest('Invalid feedback', parsed.error.issues);
  const { website, ...f } = parsed.data;

  // A bot gets the same answer as a person, and nothing is stored.
  if (website) {
    res.status(202).end();
    return;
  }

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const stored = await addFeedback(ctx.db.db, {
    ...f,
    message: f.message || undefined,
    headingId: f.headingId || undefined,
    ipHash: dailyIpHash(salt, senderKey(req.ip), now),
    day,
  });
  if (!stored) throw AppError.notFound('Lesson not found');
  res.status(202).end();
};
