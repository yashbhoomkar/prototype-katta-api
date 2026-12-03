import type { Request, Response } from 'express';

export function notFound(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.status(404).json({ error: { code: 'not_found', message: 'No such route' } });
}
