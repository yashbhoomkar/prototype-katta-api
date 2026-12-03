import type { Response } from 'express';

// Content changes rarely: browsers keep it a minute, Cloudflare five. Express adds the ETag and
// answers 304 to a matching If-None-Match when the response is sent.
export const PUBLIC_CACHE_CONTROL = 'public, max-age=60, s-maxage=300';
// Search results: a minute, in browsers and at Cloudflare alike.
export const SEARCH_CACHE_CONTROL = 'public, max-age=60';
// The sitemap is read by crawlers and the site build: Cloudflare may keep it an hour.
export const SITEMAP_CACHE_CONTROL = 'public, max-age=300, s-maxage=3600';

export function sendCacheable(res: Response, body: unknown, cacheControl = PUBLIC_CACHE_CONTROL) {
  res.set('Cache-Control', cacheControl);
  res.json(body);
}
