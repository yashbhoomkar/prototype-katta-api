import { createEtagSender, SECURITY_HEADERS } from '../utils/response.js';
import { corsHeaders, handlePreflight } from '../middleware/cors.js';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const PUBLIC_CONTENT_HEADERS = Object.freeze({
  'Cache-Control': 'public, max-age=60, stale-while-revalidate=600',
  'Access-Control-Allow-Origin': '*',
});

/**
 * Create the HTTP handler for public and session-gated content routes (/v1/site, /v1/articles, etc.).
 */
export function contentRoutes({ getBodies, signedIn, allowedOrigin }) {
  const sendPublicCached = createEtagSender(PUBLIC_CONTENT_HEADERS);
  const sendGatedCached = createEtagSender({ ...PUBLIC_CONTENT_HEADERS, 'Cache-Control': 'private, no-cache', Vary: 'Origin, Cookie' });
  const allowedOrigins = new Set([allowedOrigin].filter(Boolean));

  const gatedCors = (request) => corsHeaders(request, allowedOrigins, { credentials: true, fallbackWildcard: true });

  function sendContentError(request, response, statusCode, error) {
    response.writeHead(statusCode, { ...SECURITY_HEADERS, ...PUBLIC_CONTENT_HEADERS, 'Cache-Control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ status: 'error', error }));
  }

  function sendGated(request, response, body) {
    sendGatedCached(request, response, body, gatedCors(request));
  }

  function sendSignedOut(request, response) {
    response.writeHead(401, {
      ...SECURITY_HEADERS,
      ...PUBLIC_CONTENT_HEADERS,
      ...gatedCors(request),
      'Cache-Control': 'no-store',
    });
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ status: 'error', error: 'signed_out' }));
  }

  function matches(pathname) {
    return (
      pathname === '/v1/site' ||
      pathname === '/v1/lab' ||
      pathname === '/v1/lab/engine' ||
      pathname === '/v1/stories' ||
      pathname === '/v1/drills' ||
      pathname === '/v1/guides' ||
      pathname.startsWith('/v1/guides/') ||
      pathname === '/v1/articles' ||
      pathname.startsWith('/v1/articles/')
    );
  }

  async function handle(request, response, pathname, searchParams) {
    if (request.method === 'OPTIONS') {
      handlePreflight(response, {
        methods: 'GET, HEAD, OPTIONS',
        headers: 'If-None-Match',
        cors: { 'Access-Control-Allow-Origin': '*' },
      });
      return;
    }

    if (!['GET', 'HEAD'].includes(request.method || '')) {
      response.setHeader('Allow', 'GET, HEAD, OPTIONS');
      sendContentError(request, response, 405, 'method_not_allowed');
      return;
    }

    const bodies = getBodies();
    if (pathname === '/v1/site') return sendPublicCached(request, response, bodies.site);
    if (pathname === '/v1/drills') return sendPublicCached(request, response, bodies.drills);
    if (pathname === '/v1/guides') return sendPublicCached(request, response, bodies.guides);
    if (pathname.startsWith('/v1/guides/')) {
      const slug = pathname.slice('/v1/guides/'.length);
      const guide = SLUG.test(slug) ? bodies.guide(slug) : null;
      return guide ? sendPublicCached(request, response, guide) : sendContentError(request, response, 404, 'not_found');
    }
    if (pathname === '/v1/stories') {
      return (await signedIn(request)) ? sendGated(request, response, bodies.stories) : sendSignedOut(request, response);
    }
    if (pathname === '/v1/lab') {
      return sendGated(request, response, (await signedIn(request)) ? bodies.lab : bodies.publicLab);
    }
    if (pathname === '/v1/lab/engine') return sendPublicCached(request, response, bodies.engineLab);
    if (pathname === '/v1/articles') {
      const section = searchParams.get('section') || '';
      if (section && !SLUG.test(section)) return sendContentError(request, response, 400, 'bad_section');
      return sendPublicCached(request, response, bodies.list(section));
    }

    const rest = pathname.slice('/v1/articles/'.length);
    const solution = rest.endsWith('/solution');
    const wrong = rest.endsWith('/wrong');
    const slug = solution ? rest.slice(0, -'/solution'.length) : wrong ? rest.slice(0, -'/wrong'.length) : rest;
    if (!SLUG.test(slug)) return sendContentError(request, response, 404, 'not_found');

    const free = bodies.isFree(slug);
    if (solution || wrong) {
      if (!free && !(await signedIn(request))) return sendSignedOut(request, response);
      const body = solution ? bodies.solution(slug) : bodies.wrong(slug);
      return body ? sendGated(request, response, body) : sendContentError(request, response, 404, 'not_found');
    }

    const article = (free || (await signedIn(request))) ? bodies.article(slug) : bodies.publicArticle(slug);
    if (!article) return sendContentError(request, response, 404, 'not_found');
    return sendGated(request, response, article);
  }

  return {
    matches,
    handle(request, response, pathname, searchParams) {
      return handle(request, response, pathname, searchParams).catch((error) => {
        console.error('Content request failed:', error?.message || error);
        if (!response.headersSent) sendContentError(request, response, 500, 'internal_error');
        else response.end();
      });
    },
  };
}
