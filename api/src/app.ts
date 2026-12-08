import express from 'express';
import type { Pool } from 'pg';

export function createApp(pool: Pool) {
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

  app.use('/api', (_request, response) => {
    response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found.' } });
  });

  return app;
}
