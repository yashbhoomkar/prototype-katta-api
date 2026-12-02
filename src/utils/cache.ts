import type { Response } from 'express';

// Content changes rarely: browsers keep it a minute, Cloudflare five. Express adds the ETag and
// answers 304 to a matching If-None-Match when the response is sent.
export const PUBLIC_CACHE_CONTROL = 'public, max-age=60, s-maxage=300';

export function sendCacheable(res: Response, body: unknown) {
  res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
  res.json(body);
}
