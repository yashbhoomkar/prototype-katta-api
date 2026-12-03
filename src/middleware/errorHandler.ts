import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/AppError.js';

// The one place errors become HTTP responses. Known errors keep their status and message;
// anything unexpected is logged in full and answered with a plain 500 (no internals leak).
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  // The response already started: let Express close the connection.
  if (res.headersSent) {
    next(err);
    return;
  }
  // Errors are never cached, whatever the route's success headers were.
  res.set('Cache-Control', 'no-store');
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: 'bad_request', message: 'Invalid request', details: err.issues } });
    return;
  }
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: { code: 'bad_json', message: 'Request body is not valid JSON' } });
    return;
  }
  // Client errors raised by Express and body-parser (413 too large, 415 bad charset, ...).
  const status = httpStatusOf(err);
  if (status !== undefined) {
    res.status(status).json({ error: { code: 'bad_request', message: 'The request could not be processed' } });
    return;
  }
  req.log?.error({ err }, 'unhandled error');
  res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong' } });
}

function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { status, statusCode, expose } = err as { status?: unknown; statusCode?: unknown; expose?: unknown };
  const value = typeof status === 'number' ? status : statusCode;
  return expose === true && typeof value === 'number' && value >= 400 && value < 500 ? value : undefined;
}
