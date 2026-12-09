import express from 'express';
import type { RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError } from '../middleware/api-errors.ts';
import { requireSession } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import type { SessionService } from '../users/service.ts';
import type { StockEvents } from '../offers/stock-events.ts';
import { getReservationForBuyer, reserveUnits } from './service.ts';

const id = z.string().refine(value => value.trim().length > 0 && !value.includes('\0'));
const positiveInt = z.number().int().positive().max(2_147_483_647);
const serials = z.array(positiveInt).min(1).refine(values => new Set(values).size === values.length);
const bodySchema = z.object({
  recipientId: id.optional(),
  items: z.array(z.object({
    stockId: id,
    selection: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('pooled'), quantity: positiveInt }),
      z.object({ mode: z.literal('serials'), serials }),
      z.object({ mode: z.literal('any_available') }),
    ]),
  })).min(1),
}).refine(value => new Set(value.items.map(item => item.stockId)).size === value.items.length);

const json = express.json();
const parseJson: RequestHandler = (request, response, next) => {
  json(request, response, error => next(error ? new ApiError(400, 'VALIDATION_ERROR', 'Use a valid JSON body.') : undefined));
};

export function createReservationsRouter(pool: Pool, sessions: SessionService, now: () => Date, ttlSeconds: number, stockEvents: StockEvents) {
  const router = express.Router();
  const playerOnly = requireSession(sessions, 'player');

  router.post('/reservations', playerOnly, parseJson, async (request, response: Response<unknown, SessionLocals>) => {
    const body = bodySchema.safeParse(request.body);
    if (!body.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Check the reservation fields.');
    const result = await reserveUnits(pool, now, ttlSeconds, response.locals.session.userId, body.data, stockEvents);
    response.status(201).json(result);
  });

  router.get('/reservations/:reservationId', playerOnly, async (request, response: Response<unknown, SessionLocals>) => {
    const parsed = id.safeParse(request.params.reservationId);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid reservation ID.');
    const observedAt = now();
    const reservation = await getReservationForBuyer(pool, observedAt, parsed.data, response.locals.session.userId);
    response.set('Cache-Control', 'no-store');
    response.set('X-DropVault-Server-Time', observedAt.toISOString());
    response.json(reservation);
  });

  return router;
}
