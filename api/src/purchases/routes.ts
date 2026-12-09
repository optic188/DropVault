import express from 'express';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { requireSession } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import type { SessionService } from '../users/service.ts';
import { listPlayerPurchases } from './service.ts';

export function createPurchasesRouter(pool: Pool, sessions: SessionService) {
  const router = express.Router();
  router.get('/purchases', requireSession(sessions, 'player'), async (_request, response: Response<unknown, SessionLocals>) => {
    response.set('Cache-Control', 'no-store');
    response.json({ purchases: await listPlayerPurchases(pool, response.locals.session.userId) });
  });
  return router;
}
