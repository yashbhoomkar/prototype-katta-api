import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/AppError.js';
import { senderKey } from '../utils/ipHash.js';

export interface RateLimitOptions {
  max: number;
  windowMs: number;
  // Replaceable clock, for tests.
  now?: () => number;
}

// A small per-IP limit kept in this process's memory, for one route. It resets on restart and is
// not shared between processes, which is enough for one VPS. #28 will replace it with a general
// limiter. Fixed window: the first request from a sender opens a window of `windowMs`.
export function simpleRateLimit({ max, windowMs, now = Date.now }: RateLimitOptions) {
  // Insertion order is the order windows opened, which is also the order they expire.
  const windows = new Map<string, { count: number; resetAt: number }>();
  const MAX_KEYS = 10_000; // hard bound on memory

  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    const key = senderKey(req.ip);
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      if (!w && windows.size >= MAX_KEYS) {
        // Windows are in the order they opened and all last the same time, so the expired ones are
        // at the front: drop them until the first live one.
        for (const [k, v] of windows) {
          if (v.resetAt > t) break;
          windows.delete(k);
        }
        // Still full of live windows: refuse new senders rather than forget anyone's count.
        if (windows.size >= MAX_KEYS) {
          res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
          next(new AppError(429, 'too_many_requests', 'Too many requests, try again in a minute'));
          return;
        }
      }
      w = { count: 0, resetAt: t + windowMs };
      windows.delete(key); // re-insert so the map stays in order of window start
      windows.set(key, w);
    }
    if (++w.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((w.resetAt - t) / 1000))));
      next(new AppError(429, 'too_many_requests', 'Too many requests, try again in a minute'));
      return;
    }
    next();
  };
}
