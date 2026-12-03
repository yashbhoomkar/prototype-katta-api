import { Router } from 'express';
import type { AppContext } from '../app.js';
import { getCourse, getCourses } from '../controllers/courseController.js';
import { getSearch, getSitemap } from '../controllers/searchController.js';
import { getLatestLessons, getLesson } from '../controllers/lessonController.js';

// Read API for the library, mounted at /v1.
export function contentRoutes(ctx: AppContext) {
  const router = Router();
  router.get('/lessons/latest', getLatestLessons(ctx));
  router.get('/courses', getCourses(ctx));
  router.get('/courses/:course', getCourse(ctx));
  router.get('/courses/:course/lessons/:lesson', getLesson(ctx));
  router.get('/search', getSearch(ctx));
  router.get('/sitemap', getSitemap(ctx));
  return router;
}
