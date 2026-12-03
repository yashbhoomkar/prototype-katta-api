import { Router } from 'express';
import type { AppContext } from '../app.js';
import { deleteMe, getProgress, me, putProgress } from '../controllers/meController.js';
import { loadSession, requireAuth } from '../middleware/auth.js';

// The signed-in reader's own data, mounted at /v1/me. The only routes that load the session.
export function meRoutes(ctx: AppContext) {
  const router = Router();
  router.use(loadSession(ctx), requireAuth);
  router.get('/', me());
  router.get('/progress', getProgress(ctx));
  router.put('/progress/:course/:lesson', putProgress(ctx));
  router.delete('/', deleteMe(ctx));
  return router;
}
