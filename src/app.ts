import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import type { Logger } from 'pino';
import type { Env } from './config/env.js';
import type { DbConnection } from './db/index.js';
import { requestLogger } from './middleware/requestLogger.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { healthRoutes } from './routes/health.js';
import { contentRoutes } from './routes/contentRoutes.js';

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
  app.use(express.json({ limit: '100kb' }));

  // Public, read-only routes answer every origin the same way (`Access-Control-Allow-Origin: *`,
  // no credentials). Cloudflare ignores `Vary: Origin`, so a header that changed with the request's
  // Origin would be cached for one site and served to another. Routes that use the sign-in cookie
  // get their own credentialed CORS limited to CORS_ORIGINS.
  const publicCors = cors();
  app.use(publicCors, healthRoutes(ctx));
  app.use('/v1', publicCors, contentRoutes(ctx));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
