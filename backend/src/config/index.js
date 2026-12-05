import path from 'node:path';

/**
 * Load and validate core HTTP server configuration from environment variables.
 */
export function loadServerConfig(env = process.env, backendRoot) {
  const host = env.HOST || '127.0.0.1';
  const port = Number(env.PORT || 5000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  return {
    host,
    port,
    allowedOrigin: env.FRONTEND_ORIGIN || 'https://tech.katta.cc',
    analyticsOrigin: env.ANALYTICS_ORIGIN ?? 'https://analytics.katta.cc',
    contentDir: env.CONTENT_DIR || path.join(path.dirname(backendRoot), 'content'),
  };
}
