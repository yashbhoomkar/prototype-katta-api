/**
 * Build CORS headers for an allowlist of credentialed origins.
 */
export function corsHeaders(request, allowedOrigins, { credentials = true, fallbackWildcard = false } = {}) {
  const origin = request.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      ...(credentials ? { 'Access-Control-Allow-Credentials': 'true' } : {}),
      Vary: 'Origin',
    };
  }
  return fallbackWildcard ? { 'Access-Control-Allow-Origin': '*' } : {};
}

/**
 * Reply to an HTTP OPTIONS preflight request with 204 No Content.
 */
export function handlePreflight(response, { methods, headers = 'Content-Type', maxAge = '600', cors = {} }) {
  response.writeHead(204, {
    ...cors,
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': headers,
    'Access-Control-Max-Age': maxAge,
  });
  response.end();
}
