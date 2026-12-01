import { createHash } from 'node:crypto';

/** Content-Security-Policy for JSON API responses so they never execute as HTML. */
export const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

/** Baseline security headers attached to every JSON response. */
export const SECURITY_HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': JSON_CSP,
});

/**
 * Send a non-cacheable JSON response (or HEAD with no body).
 */
export function sendJson(request, response, statusCode, body, extraHeaders = {}) {
  response.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(body));
}

/**
 * Create an ETag-aware JSON sender backed by a WeakMap keyed on the body object.
 */
export function createEtagSender(defaultHeaders = {}) {
  const etagCache = new WeakMap();

  return function sendCached(request, response, body, extraHeaders = {}) {
    let entry = etagCache.get(body);
    if (!entry) {
      const buffer = Buffer.from(JSON.stringify(body), 'utf8');
      entry = {
        buffer,
        length: buffer.byteLength,
        etag: `"${createHash('sha1').update(buffer).digest('base64url')}"`,
      };
      etagCache.set(body, entry);
    }
    const headers = {
      ...SECURITY_HEADERS,
      ...defaultHeaders,
      ...extraHeaders,
      'Content-Length': entry.length,
      ETag: entry.etag,
    };
    if (request.headers['if-none-match'] === entry.etag) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    response.writeHead(200, headers);
    response.end(request.method === 'HEAD' ? undefined : entry.buffer);
  };
}
