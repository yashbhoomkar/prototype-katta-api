import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import { listSitemap, MARK_END, MARK_START, searchPublishedLessons } from '../models/lessonModel.js';
import { AppError } from '../utils/AppError.js';
import { SEARCH_CACHE_CONTROL, SITEMAP_CACHE_CONTROL, sendCacheable } from '../utils/cache.js';

// Postgres text cannot hold NUL, so reject it here (a 400) instead of failing in the query (a 500).
const noNul = (s: string) => !s.includes('\0');
const query = z.object({ q: z.string().trim().min(2).max(100).refine(noNul) });

// The snippet is lesson text with <mark> around the matches. The text is escaped first, so the
// only markup in it is the <mark> tags and the website may render it as HTML.
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const toSafeSnippet = (raw: string) => escapeHtml(raw).replaceAll(MARK_START, '<mark>').replaceAll(MARK_END, '</mark>');

// GET /v1/search?q=: up to 20 published lessons, best match first.
export const getSearch = (ctx: AppContext) => async (req: Request, res: Response) => {
  const parsed = query.safeParse(req.query);
  if (!parsed.success) throw AppError.badRequest('q must be 2 to 100 characters', parsed.error.issues);
  const rows = await searchPublishedLessons(ctx.db.db, parsed.data.q);
  sendCacheable(
    res,
    {
      q: parsed.data.q,
      results: rows.map((r) => ({
        courseSlug: r.courseSlug,
        lessonSlug: r.lessonSlug,
        title: r.title,
        snippet: toSafeSnippet(r.snippet),
      })),
    },
    SEARCH_CACHE_CONTROL,
  );
};

// GET /v1/sitemap: every published course and lesson, for the website's sitemap.xml.
export const getSitemap = (ctx: AppContext) => async (_req: Request, res: Response) => {
  const courses = await listSitemap(ctx.db.db);
  sendCacheable(res, { courses }, SITEMAP_CACHE_CONTROL);
};
