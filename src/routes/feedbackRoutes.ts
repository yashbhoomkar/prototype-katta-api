import { Router } from 'express';
import type { AppContext } from '../app.js';
import { postFeedback } from '../controllers/feedbackController.js';
import { simpleRateLimit } from '../middleware/simpleRateLimit.js';

// 10 a minute per IP for this route only; #28 will generalise the limiter.
export function feedbackRoutes(ctx: AppContext) {
  const router = Router();
  router.post('/feedback', simpleRateLimit({ max: 10, windowMs: 60_000 }), postFeedback(ctx));
  return router;
}
