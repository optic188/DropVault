import express from 'express';
import type { Pool } from 'pg';
import { requireSession } from '../middleware/session.ts';
import type { SessionService } from '../users/service.ts';
import { listOrdersForAdmin } from './service.ts';

export function createAdminOrdersRouter(pool: Pool, sessions: SessionService) {
  const router = express.Router();
  router.get('/admin/orders', requireSession(sessions, 'admin'), async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json({ orders: await listOrdersForAdmin(pool) });
  });
  return router;
}
