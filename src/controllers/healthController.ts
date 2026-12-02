import type { Request, Response } from 'express';
import type { AppContext } from '../app.js';

// GET /health: the process is up. Never touches the database, so it stays cheap.
export const health = (ctx: AppContext) => (_req: Request, res: Response) => {
  res.json({ status: 'ok', version: ctx.env.APP_VERSION, uptimeSeconds: Math.round(process.uptime()) });
};

// GET /ready: the process can serve real traffic (the database answers).
export const ready = (ctx: AppContext) => async (_req: Request, res: Response) => {
  const database = await ctx.db.ping();
  res.status(database ? 200 : 503).json({ status: database ? 'ready' : 'not_ready', checks: { database } });
};
