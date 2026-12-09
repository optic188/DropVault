import { createHmac } from 'node:crypto';
import express from 'express';
import type { RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError } from '../middleware/api-errors.ts';
import { requireSession } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import type { StockEvents } from '../offers/stock-events.ts';
import type { SessionService } from '../users/service.ts';
import { createPaymentService } from './service.ts';
import type { PaymentConfig } from './service.ts';
import { createPaymentWebhookService, parsePaymentEvent, verifyPaymentSignature } from './webhook.ts';

const bodySchema = z.object({ reservationId: z.string().min(1).refine(value => !value.includes('\0')) }).strict();
const json = express.json();
const parseJson: RequestHandler = (request, response, next) => {
  json(request, response, error => next(error ? new ApiError(400, 'VALIDATION_ERROR', 'Use a valid JSON body.') : undefined));
};

export function createPaymentsRouter(pool: Pool, sessions: SessionService, now: () => Date, events: StockEvents, config: PaymentConfig) {
  if (config.webhookSecret.length < 32) throw new Error('WEBHOOK_SECRET must contain at least 32 characters.');
  const router = express.Router();
  const playerOnly = requireSession(sessions, 'player');
  const payments = createPaymentService(pool, now, config);
  const processPaymentEvent = createPaymentWebhookService(pool, now, events, config);
  router.post('/checkouts/webhook', async (request, response) => {
    const chunks: Buffer[] = [];
    const digest = createHmac('sha256', config.webhookSecret);
    let length = 0;
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      length += bytes.length;
      digest.update(bytes);
      if (length <= 1_048_576) chunks.push(bytes);
      else chunks.length = 0;
    }
    verifyPaymentSignature(digest.digest(), request.get('X-Webhook-Signature'));
    if (length > 1_048_576) throw new ApiError(400, 'VALIDATION_ERROR', 'Webhook body is too large.');
    const event = parsePaymentEvent(Buffer.concat(chunks));
    await processPaymentEvent(event);
    response.json({ received: true });
  });
  router.post('/checkouts', playerOnly, parseJson, async (request, response: Response<unknown, SessionLocals>) => {
    const key = request.get('Idempotency-Key');
    const body = bodySchema.safeParse(request.body);
    if (!key) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Provide an idempotency key.');
    if (!key.trim() || !body.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid idempotency key and reservation.');
    }
    const result = await payments.startCheckout(response.locals.session.userId, key, body.data.reservationId);
    response.status(result.created ? 201 : 200).json(result.body);
  });
  router.get('/checkouts/:checkoutId', playerOnly, async (request, response: Response<unknown, SessionLocals>) => {
    const checkoutId = z.string().min(1).refine(value => !value.includes('\0')).safeParse(request.params.checkoutId);
    if (!checkoutId.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid checkout ID.');
    response.set('Cache-Control', 'no-store');
    response.json(await payments.readCheckout(response.locals.session.userId, checkoutId.data));
  });
  return router;
}
