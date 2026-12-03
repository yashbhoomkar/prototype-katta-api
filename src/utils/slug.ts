import type { Request } from 'express';
import { z } from 'zod';
import { SLUG_MAX_LENGTH, SLUG_PATTERN } from '../models/shared.js';
import { AppError } from './AppError.js';

// A slug as it appears in a URL. The same pattern the database CHECK constraints use.
const slug = z
  .string()
  .max(SLUG_MAX_LENGTH)
  .regex(new RegExp(SLUG_PATTERN), 'must be lowercase words joined by single hyphens');

const courseParams = z.object({ course: slug });
const lessonParams = z.object({ course: slug, lesson: slug });

function parse<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const result = schema.safeParse(req.params);
  if (!result.success) {
    throw AppError.badRequest('Invalid slug in the URL', result.error.issues);
  }
  return result.data;
}

export const parseCourseParams = (req: Request) => parse(courseParams, req);
export const parseLessonParams = (req: Request) => parse(lessonParams, req);
