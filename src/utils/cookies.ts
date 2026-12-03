import type { CookieOptions, Request, Response } from 'express';

// Reads one cookie from the Cookie header (express has no cookie parser built in).
export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined; // a broken escape means the cookie is not ours
      }
    }
  }
  return undefined;
}

// Every cookie we set: no script access, HTTPS only, not sent on cross-site subrequests.
// No Domain, so the browser keeps it to the API host alone.
const base: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' };

export const SESSION_COOKIE = 'tk_session';
export const OAUTH_COOKIE = 'tk_oauth';
const OAUTH_PATH = '/v1/auth';

export const setSessionCookie = (res: Response, token: string, maxAgeMs: number) =>
  res.cookie(SESSION_COOKIE, token, { ...base, path: '/', maxAge: maxAgeMs });
export const clearSessionCookie = (res: Response) => res.clearCookie(SESSION_COOKIE, { ...base, path: '/' });
export const setOAuthCookie = (res: Response, value: string, maxAgeMs: number) =>
  res.cookie(OAUTH_COOKIE, value, { ...base, path: OAUTH_PATH, maxAge: maxAgeMs });
export const clearOAuthCookie = (res: Response) => res.clearCookie(OAUTH_COOKIE, { ...base, path: OAUTH_PATH });
