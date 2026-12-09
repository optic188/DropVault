import { join } from 'node:path';
import express from 'express';
import type { Pool } from 'pg';
import { handleApiError } from './middleware/api-errors.ts';
import { createGiftsRouter } from './gifts/routes.ts';
import { createOffersRouter } from './offers/routes.ts';
import { createStockEvents } from './offers/stock-events.ts';
import type { StockEvents } from './offers/stock-events.ts';
import { createAdminOrdersRouter } from './orders/routes.ts';
import { createPaymentsRouter } from './payments/routes.ts';
import type { PaymentConfig } from './payments/service.ts';
import { createPurchasesRouter } from './purchases/routes.ts';
import { createReservationsRouter } from './reservations/routes.ts';
import { createSessionRouter } from './users/routes.ts';
import { createSessionService } from './users/service.ts';

type AppOptions = {
  sessionSecret: string;
  webDirectory?: string;
  secureCookies?: boolean;
  now?: () => Date;
  reservationTtlSeconds?: number;
  stockEvents?: StockEvents;
  payment?: PaymentConfig;
};

export function createApp(pool: Pool, {
  sessionSecret, webDirectory, secureCookies = false, now = () => new Date(), reservationTtlSeconds = 420, stockEvents, payment,
}: AppOptions) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/api/health', async (_request, response) => {
    try {
      await pool.query('SELECT 1');
      response.json({ data: { status: 'ok' } });
    } catch (error) {
      console.error('PostgreSQL readiness check failed:', error);
      response.status(503).json({ error: { code: 'UNAVAILABLE', message: 'Database unavailable.' } });
    }
  });

  const sessions = createSessionService(pool, sessionSecret, now);
  const events = stockEvents ?? createStockEvents(pool, now);
  app.use('/api', createSessionRouter(sessions, secureCookies));
  app.use('/api', createOffersRouter(pool, sessions, now, events));
  app.use('/api', createAdminOrdersRouter(pool, sessions));
  app.use('/api', createReservationsRouter(pool, sessions, now, reservationTtlSeconds, events));
  app.use('/api', createPurchasesRouter(pool, sessions));
  app.use('/api', createGiftsRouter(pool, sessions, now));
  if (payment) app.use('/api', createPaymentsRouter(pool, sessions, now, events, payment));

  app.use('/api', (_request, response) => {
    response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found.' } });
  });
  app.use('/api', handleApiError);

  if (webDirectory) {
    app.use(express.static(webDirectory));
    app.get('/{*path}', (request, response, next) => {
      if (!request.get('accept')?.includes('text/html')) return next();
      response.sendFile(join(webDirectory, 'index.html'));
    });
  }

  return app;
}
