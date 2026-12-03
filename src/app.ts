import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import type { Logger } from 'pino';
import type { Env } from './config/env.js';
import type { DbConnection } from './db/index.js';
import { requestLogger } from './middleware/requestLogger.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { requireWebOrigin, noStore } from './middleware/auth.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/authRoutes.js';
import { meRoutes } from './routes/meRoutes.js';
import { contentRoutes } from './routes/contentRoutes.js';
import { feedbackRoutes } from './routes/feedbackRoutes.js';

// What routes and controllers need. Passed in (not imported) so tests can supply their own.
export interface AppContext {
  env: Env;
  db: DbConnection;
  logger: Logger;
}

// Builds the Express app without starting it (server.ts listens; tests call this directly).
export function createApp(ctx: AppContext) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // nginx sits in front on the VPS

  app.use(requestLogger(ctx.logger));
  app.use(helmet());
  // Before the body parser, so a malformed or oversized POST body still gets CORS headers and the
  // website can read the error.
  const publicCors = cors();
  app.use('/v1/feedback', publicCors);
  app.use(express.json({ limit: '100kb' }));

  // The one state-changing public route: no cookie, so there is nothing for a forged request to
  // ride on and no web-origin check; it answers every origin (`*`) and is limited per IP instead.
  // Mounted before the origin check below, which is for the cookie routes.
  app.use('/v1', feedbackRoutes(ctx));

  // Routes that use the sign-in cookie: credentialed CORS for our own website origins only, never
  // cached. Every state-changing request under /v1 must come from one of those origins (CSRF).
  // They are mounted before the public routes, so the public `*` header never lands on them.
  const credentialedCors = cors({ origin: ctx.env.CORS_ORIGINS, credentials: true });
  app.use('/v1', requireWebOrigin(ctx));
  // Each ends in notFound so an unknown path cannot fall through to the public `*` CORS below.
  app.use('/v1/auth', noStore, credentialedCors, authRoutes(ctx), notFound);
  app.use('/v1/me', noStore, credentialedCors, meRoutes(ctx), notFound);

  // Public, read-only routes answer every origin the same way (`Access-Control-Allow-Origin: *`,
  // no credentials). Cloudflare ignores `Vary: Origin`, so a header that changed with the request's
  // Origin would be cached for one site and served to another.
  app.use(publicCors, healthRoutes(ctx));
  app.use('/v1', publicCors, contentRoutes(ctx));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
