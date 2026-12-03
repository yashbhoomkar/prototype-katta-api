import { loadEnv } from './config/env.js';
import { connectDb } from './db/index.js';
import { createLogger } from './utils/logger.js';
import { createApp } from './app.js';

// Like the course's server.js: read settings, connect the database, start listening.
const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV === 'development');
const db = connectDb(env.DATABASE_URL, env.DATABASE_POOL_MAX, (err) =>
  logger.warn({ err }, 'idle database connection dropped'),
);
const app = createApp({ env, db, logger });

const server = app.listen(env.PORT, env.HOST, () => {
  logger.info({ port: env.PORT, host: env.HOST, version: env.APP_VERSION }, 'tech-katta-api listening');
});

// On stop or restart: finish in-flight requests, then close the database pool.
let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  const force = setTimeout(() => process.exit(1), 10_000).unref();
  server.close(async () => {
    await db.close().catch(() => undefined);
    clearTimeout(force);
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
