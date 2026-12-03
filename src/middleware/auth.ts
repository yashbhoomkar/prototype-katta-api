import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppContext } from '../app.js';
import { findSessionUser, SESSION_DAYS, touchSession } from '../models/sessionModel.js';
import type { PublicUser } from '../models/userModel.js';
import { AppError } from '../utils/AppError.js';
import { readCookie, SESSION_COOKIE, setSessionCookie } from '../utils/cookies.js';
import { sha256Hex } from '../utils/tokens.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: PublicUser;
  }
}

// What randomToken() produces: 32 bytes in base64url. Anything else is not ours, so skip the database.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export const sessionTokenOf = (req: Request) => {
  const token = readCookie(req, SESSION_COOKIE);
  return token && TOKEN_SHAPE.test(token) ? token : undefined;
};

// Attaches req.user when the cookie holds a live session: one indexed query, plus one update the
// first time in a day (sliding expiry). Mounted only on routes that need it, so public content
// routes stay cacheable and never touch this.
export const loadSession =
  (ctx: AppContext): RequestHandler =>
  async (req: Request, res: Response, next: NextFunction) => {
    const token = sessionTokenOf(req);
    if (!token) return next();
    try {
      const id = sha256Hex(token);
      const found = await findSessionUser(ctx.db.db, id);
      if (found) {
        req.user = found.user;
        if (found.due) {
          // Best effort: the reader is already signed in, so a failed refresh must not fail the request.
          await touchSession(ctx.db.db, id).then(
            () => setSessionCookie(res, token, SESSION_DAYS * 86_400_000),
            (err) => req.log.warn({ errorName: (err as Error).name }, 'session refresh failed'),
          );
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  next(req.user ? undefined : AppError.unauthorized());
}

// CSRF defence for cookie sessions: a browser always sends Origin on a cross-origin POST/PUT/DELETE,
// so a state-changing request must come from one of our own web origins.
export const requireWebOrigin =
  (ctx: AppContext): RequestHandler =>
  (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    next(
      origin && ctx.env.CORS_ORIGINS.includes(origin) ? undefined : AppError.forbidden('Request origin not allowed'),
    );
  };

export const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
