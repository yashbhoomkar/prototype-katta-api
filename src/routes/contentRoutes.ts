import { Router } from 'express';
import type { AppContext } from '../app.js';
import { getCourse, getCourses } from '../controllers/courseController.js';
import { getLesson } from '../controllers/lessonController.js';

// Read API for the library, mounted at /v1.
export function contentRoutes(ctx: AppContext) {
  const router = Router();
  router.get('/courses', getCourses(ctx));
  router.get('/courses/:course', getCourse(ctx));
  router.get('/courses/:course/lessons/:lesson', getLesson(ctx));
  return router;
}
