import { z } from 'zod';
import { SLUG_MAX_LENGTH, SLUG_PATTERN } from '../models/shared.js';

// The shapes of the three kinds of YAML a course folder holds. Unknown keys are rejected so a
// typo ("sumary:") is an error instead of silently ignored.
export const slugSchema = z
  .string()
  .max(SLUG_MAX_LENGTH, `at most ${SLUG_MAX_LENGTH} characters`)
  .regex(new RegExp(SLUG_PATTERN), 'lowercase letters, digits and single hyphens only');

const title = z.string().trim().min(1, 'must not be empty');
// A blank `summary:` (YAML null) counts as empty, like leaving the key out.
const summary = z
  .string()
  .nullish()
  .transform((v) => v?.trim() ?? '');

export const courseFileSchema = z
  .strictObject({
    slug: slugSchema,
    title,
    summary,
    status: z.enum(['open', 'coming_soon']),
    position: z.number().int().min(0).default(0),
  })
  .describe('course.yaml');

export const moduleFileSchema = z.strictObject({ title, summary }).describe('module.yaml');

// An ISO date (UTC midnight) or a date-time with a time zone, so the result never depends on the
// machine's clock settings. Returns undefined when the text is not one.
export function parseInstant(text: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/.exec(text);
  if (!m) return undefined;
  // Date.parse rolls 2026-02-31 forward to March; an impossible calendar day is an error instead.
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

// Empty or missing means draft.
const publishedAt = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v, ctx) => {
    const s = v?.trim();
    if (!s) return null;
    const date = parseInstant(s);
    if (!date) {
      ctx.addIssue({ code: 'custom', message: 'must be an ISO date or date-time, or empty for a draft' });
      return z.NEVER;
    }
    return date;
  });

export const lessonFrontMatterSchema = z
  .strictObject({
    slug: slugSchema.optional(),
    title,
    summary,
    is_free: z.boolean(),
    published_at: publishedAt,
  })
  .describe('lesson front matter');

export type CourseFile = z.infer<typeof courseFileSchema>;
