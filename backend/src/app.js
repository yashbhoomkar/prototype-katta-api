import { sendJson } from './utils/response.js';
import { corsHeaders, handlePreflight } from './middleware/cors.js';

const HEALTH_PATHS = new Set(['/health', '/health/', '/health/live', '/health/ready', '/api/health']);

/**
 * Create the main HTTP request dispatcher from modular domain route handlers.
 */
export function createApp({ allowedOrigin, content, account, accountPaths, practice, healthPayload }) {
  const allowedOrigins = new Set([allowedOrigin].filter(Boolean));
  const jsonCors = (request) => corsHeaders(request, allowedOrigins, { credentials: false, fallbackWildcard: true });
  const replyJson = (request, response, statusCode, body) => sendJson(request, response, statusCode, body, jsonCors(request));

  return function route(request, response) {
    let url;
    try {
      url = new URL(request.url || '/', 'http://localhost');
    } catch {
      return replyJson(request, response, 400, { status: 'error', error: 'bad_request' });
    }

    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

    if (content.matches(pathname)) {
      return content.handle(request, response, pathname, url.searchParams);
    }
    if (accountPaths.has(pathname)) {
      return account(request, response, pathname, url.searchParams);
    }
    if (pathname.startsWith('/v1/practice/')) {
      return practice(request, response, pathname);
    }

    if (request.method === 'OPTIONS') {
      handlePreflight(response, {
        methods: 'GET, HEAD, OPTIONS',
        cors: jsonCors(request),
      });
      return;
    }

    if (HEALTH_PATHS.has(pathname)) {
      if (!['GET', 'HEAD'].includes(request.method || '')) {
        response.setHeader('Allow', 'GET, HEAD, OPTIONS');
        return replyJson(request, response, 405, { status: 'error', error: 'method_not_allowed' });
      }
      return replyJson(request, response, 200, healthPayload());
    }

    return replyJson(request, response, 404, {
      status: 'error',
      error: 'not_found',
      message: 'Route not found',
    });
  };
}
