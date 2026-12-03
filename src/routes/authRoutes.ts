import { Router } from 'express';
import type { AppContext } from '../app.js';
import { callback, logout, start } from '../controllers/authController.js';

// Sign-in with Google, mounted at /v1/auth.
export function authRoutes(ctx: AppContext) {
  const router = Router();
  router.get('/google/start', start(ctx));
  router.get('/google/callback', callback(ctx));
  router.post('/logout', logout(ctx));
  return router;
}
