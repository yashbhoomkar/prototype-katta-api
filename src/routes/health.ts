import { Router } from 'express';
import type { AppContext } from '../app.js';
import { health, ready } from '../controllers/healthController.js';

export function healthRoutes(ctx: AppContext) {
  const router = Router();
  router.get('/health', health(ctx));
  router.get('/ready', ready(ctx));
  return router;
}
