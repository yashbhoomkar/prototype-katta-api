import type { Request, Response } from 'express';
import type { AppContext } from '../app.js';
import { createSession, deleteExpiredSessions, deleteSession, SESSION_DAYS } from '../models/sessionModel.js';
import { signInWithProvider } from '../models/userModel.js';
import {
  clearOAuthCookie,
  clearSessionCookie,
  OAUTH_COOKIE,
  readCookie,
  setOAuthCookie,
  setSessionCookie,
} from '../utils/cookies.js';
import { authorizeUrl, fetchProfile, PROVIDER, providerConfig } from '../utils/oauth.js';
import { pkceChallenge, randomToken, safeEqual, sha256Hex, signValue, verifyValue } from '../utils/tokens.js';
import { sessionTokenOf } from '../middleware/auth.js';

const ATTEMPT_SECONDS = 600;

interface Attempt {
  provider: string;
  state: string;
  verifier: string;
  returnTo: string;
}

// Only an absolute URL on one of our own web origins; anything else goes to the first origin.
// Parsing first means tricks like https://web.example@evil.test or //evil.test cannot pass.
export function safeReturnTo(requested: unknown, webOrigins: string[]): string {
  if (typeof requested === 'string') {
    try {
      const url = new URL(requested);
      if (webOrigins.includes(url.origin)) return url.href;
    } catch {
      // not a URL: fall through
    }
  }
  return `${webOrigins[0]}/`;
}

// GET /v1/auth/google/start: send the browser to the provider.
// The state and PKCE verifier travel in a short-lived signed cookie, to be checked on the way back.
export const start = (ctx: AppContext) => (req: Request, res: Response) => {
  const cfg = providerConfig(ctx.env);
  const attempt: Attempt = {
    provider: PROVIDER,
    state: randomToken(),
    verifier: randomToken(),
    returnTo: safeReturnTo(req.query.returnTo, ctx.env.CORS_ORIGINS),
  };
  setOAuthCookie(res, signValue(attempt, ctx.env.AUTH_COOKIE_SECRET!, ATTEMPT_SECONDS), ATTEMPT_SECONDS * 1000);
  res.redirect(302, authorizeUrl(cfg, attempt.state, pkceChallenge(attempt.verifier)));
};

// GET /v1/auth/google/callback: check the state, trade the code, sign the user in, go back to the site.
export const callback = (ctx: AppContext) => async (req: Request, res: Response) => {
  const cfg = providerConfig(ctx.env);
  const attempt = verifyValue<Attempt>(readCookie(req, OAUTH_COOKIE), ctx.env.AUTH_COOKIE_SECRET!);
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  // One attempt, one use. The cookie is cleared whatever happens next.
  clearOAuthCookie(res);
  const valid = attempt && attempt.provider === PROVIDER && safeEqual(state, attempt.state);
  // The browser is mid-redirect from the provider: send it back to the site, not to a JSON page.
  // An unverified attempt cannot name where to go, so it goes to the site's first origin.
  const back = (error?: string) => {
    const url = new URL(valid ? attempt.returnTo : `${ctx.env.CORS_ORIGINS[0]}/`);
    if (error) url.searchParams.set('auth_error', error);
    res.redirect(302, url.toString());
  };
  if (!valid) return back('expired');

  const code = req.query.code;
  if (typeof code !== 'string' || !code) return back(typeof req.query.error === 'string' ? 'denied' : 'failed');

  // Always a brand-new session: a cookie sent with this request is never reused (no fixation).
  const token = randomToken();
  try {
    const profile = await fetchProfile(cfg, code, attempt.verifier);
    const userId = await signInWithProvider(ctx.db.db, PROVIDER, profile);
    await createSession(ctx.db.db, sha256Hex(token), userId, req.headers['user-agent']);
  } catch (err) {
    // Not the whole error: a database error can quote the email address it was inserting.
    const errorCode =
      (err as { cause?: { code?: string }; code?: string }).cause?.code ?? (err as { code?: string }).code;
    req.log.warn({ provider: PROVIDER, errorName: (err as Error).name, errorCode }, 'sign-in failed');
    return back('failed');
  }
  setSessionCookie(res, token, SESSION_DAYS * 86_400_000);
  back();
  // Housekeeping after the response: expired sessions go in small batches, on login only.
  deleteExpiredSessions(ctx.db.db).catch((err) => req.log.warn({ err }, 'session cleanup failed'));
};

// POST /v1/auth/logout: forget this browser's session.
export const logout = (ctx: AppContext) => async (req: Request, res: Response) => {
  const token = sessionTokenOf(req);
  // Cleared first: if the delete fails the browser still forgets the cookie (the row expires on its own).
  clearSessionCookie(res);
  if (token) await deleteSession(ctx.db.db, sha256Hex(token));
  res.status(204).end();
};
