import express from 'express';
import type { RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError } from '../middleware/api-errors.ts';
import { requireSession } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import type { SessionService } from '../users/service.ts';
import { claimGift, listGiftInbox } from './service.ts';

const claimBody = z.strictObject({ token: z.string().min(1) });
const json = express.json();
const parseJson: RequestHandler = (request, response, next) => {
  json(request, response, error => next(error ? new ApiError(400, 'VALIDATION_ERROR', 'Use a valid JSON body.') : undefined));
};

export function createGiftsRouter(pool: Pool, sessions: SessionService, now: () => Date) {
  const router = express.Router();
  router.get('/gifts/inbox', requireSession(sessions, 'player'), async (_request, response: Response<unknown, SessionLocals>) => {
    response.set('Cache-Control', 'no-store');
    response.json({ gifts: await listGiftInbox(pool, response.locals.session.userId, now) });
  });
  router.post('/gifts/claim', requireSession(sessions, 'player'), parseJson, async (request, response: Response<unknown, SessionLocals>) => {
    const body = claimBody.safeParse(request.body);
    if (!body.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid claim token.');
    response.set('Cache-Control', 'no-store');
    response.json(await claimGift(pool, now, response.locals.session.userId, body.data.token));
  });
  return router;
}
