import { randomUUID } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { createWebhookDelivery } from './webhook-delivery.ts';
import type { Delivery } from './webhook-delivery.ts';

const sessionBody = z.object({
  reservationId: z.string().min(1),
  amountMinor: z.int().nonnegative(),
  webhookUrl: z.url({ protocol: /^https?$/ }),
  returnUrl: z.url({ protocol: /^https?$/ }),
});
const deliveryBody = z.object({
  eventId: z.string().min(1), providerPaymentId: z.string().min(1), type: z.enum(['succeeded', 'failed']),
});
const testConfig = z.object({
  sessionDelayMs: z.int().min(0).max(15_000).optional(),
  dropNextSessionResponse: z.boolean().optional(),
  dropNextRefundResponse: z.boolean().optional(),
  rejectNextRefund: z.boolean().optional(),
  refundRejectionDelayMs: z.int().min(0).max(15_000).optional(),
  pauseOutcomes: z.boolean().optional(),
});

type Session = z.infer<typeof sessionBody>;
export function createApp(secret = process.env.WEBHOOK_SECRET ?? '') {
  if (secret.length < 32) throw new Error('WEBHOOK_SECRET must contain at least 32 characters.');
  const app = express();
  const sessions = new Map<string, Session>();
  const refunds = new Map<string, { providerRefundId: string; amountMinor: number }>();
  const { deliver, deliveries } = createWebhookDelivery(secret, paymentId => sessions.get(paymentId)?.webhookUrl);
  const pendingOutcomes: Delivery[] = [];
  let sessionAttempts = 0;
  let activeSessionAttempts = 0;
  let maxConcurrentSessionAttempts = 0;
  let refundAttempts = 0;
  let settings = { sessionDelayMs: 0, dropNextSessionResponse: false, dropNextRefundResponse: false,
    rejectNextRefund: false, refundRejectionDelayMs: 0, pauseOutcomes: false };
  app.disable('x-powered-by');

  app.get('/health', (_request, response) => {
    response.json({ status: 'ok', service: 'mock-payment' });
  });

  app.put('/sessions/:checkoutId', express.json(), async (request, response) => {
    const checkoutId = request.params.checkoutId;
    const input = sessionBody.safeParse(request.body);
    if (typeof checkoutId !== 'string' || !input.success) {
      response.status(400).json({ error: 'Invalid session.' });
      return;
    }
    const existing = sessions.get(checkoutId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(input.data)) {
      response.status(409).json({ error: 'Session already exists.' });
      return;
    }
    sessionAttempts += 1;
    activeSessionAttempts += 1;
    maxConcurrentSessionAttempts = Math.max(maxConcurrentSessionAttempts, activeSessionAttempts);
    try {
      if (!existing) sessions.set(checkoutId, input.data);
      if (settings.sessionDelayMs) await new Promise(resolve => setTimeout(resolve, settings.sessionDelayMs));
      if (settings.dropNextSessionResponse) {
        settings.dropNextSessionResponse = false;
        request.socket.destroy();
        return;
      }
      const checkoutUrl = `${request.protocol}://${request.get('host')}/checkout/${encodeURIComponent(checkoutId)}`;
      response.status(existing ? 200 : 201).json({ providerPaymentId: checkoutId, checkoutUrl });
    } finally {
      activeSessionAttempts -= 1;
    }
  });

  app.get('/checkout/:checkoutId', (request, response) => {
    const checkoutId = request.params.checkoutId;
    if (typeof checkoutId !== 'string' || !sessions.has(checkoutId)) {
      response.status(404).send('Payment session not found.');
      return;
    }
    const action = `/checkout/${encodeURIComponent(checkoutId)}/outcome`;
    response.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock payment</title></head>
      <body><main><h1>Mock payment</h1><form method="post" action="${action}">
        <button name="action" value="succeed">Succeed</button>
        <button name="action" value="fail">Fail</button>
        <button name="action" value="slow">Slow</button>
      </form></main></body></html>`);
  });

  app.post('/checkout/:checkoutId/outcome', express.urlencoded({ extended: false }), (request, response) => {
    const checkoutId = request.params.checkoutId;
    const session = sessions.get(checkoutId);
    const action = z.enum(['succeed', 'fail', 'slow']).safeParse(request.body?.action);
    if (!session || !action.success) { response.status(404).send('Payment session not found.'); return; }
    const event: Delivery = { eventId: randomUUID(), providerPaymentId: checkoutId,
      type: action.data === 'fail' ? 'failed' : 'succeeded' };
    if (settings.pauseOutcomes) pendingOutcomes.push(event);
    else {
      const timer = setTimeout(() => { void deliver(event).catch(() => undefined); }, action.data === 'slow' ? 3_000 : 500);
      timer.unref();
    }
    response.redirect(303, session.returnUrl);
  });

  app.put('/refunds/:providerPaymentId', express.json(), async (request, response) => {
    const paymentId = request.params.providerPaymentId;
    const amount = z.object({ amountMinor: z.int().nonnegative() }).safeParse(request.body);
    const session = sessions.get(paymentId);
    if (!session || !amount.success || amount.data.amountMinor !== session.amountMinor) {
      response.status(400).json({ error: 'Invalid full refund.' }); return;
    }
    refundAttempts += 1;
    if (settings.rejectNextRefund) {
      settings.rejectNextRefund = false;
      if (settings.refundRejectionDelayMs) await new Promise(resolve => setTimeout(resolve, settings.refundRejectionDelayMs));
      response.status(422).json({ error: 'Refund rejected.' }); return;
    }
    let refund = refunds.get(paymentId);
    if (!refund) {
      refund = { providerRefundId: randomUUID(), amountMinor: amount.data.amountMinor };
      refunds.set(paymentId, refund);
    }
    if (settings.dropNextRefundResponse) {
      settings.dropNextRefundResponse = false;
      request.socket.destroy(); return;
    }
    response.json(refund);
  });

  app.post('/__test/config', express.json(), (request, response) => {
    const config = testConfig.safeParse(request.body);
    if (!config.success) { response.status(400).json({ error: 'Invalid test config.' }); return; }
    settings = { ...settings, ...config.data };
    response.json({ ok: true });
  });
  app.post('/__test/flush', async (_request, response) => {
    const statuses: number[] = [];
    for (const event of pendingOutcomes.splice(0)) statuses.push(await deliver(event));
    response.json({ statuses });
  });
  app.get('/__test/state', (_request, response) => {
    response.json({ sessions: [...sessions.entries()].map(([providerPaymentId, session]) => ({ providerPaymentId, ...session })),
      sessionAttempts, activeSessionAttempts, maxConcurrentSessionAttempts,
      refunds: [...refunds.entries()].map(([providerPaymentId, refund]) => ({ providerPaymentId, ...refund })), refundAttempts, deliveries });
  });
  app.post('/__test/deliveries', express.json(), async (request, response) => {
    const event = deliveryBody.safeParse(request.body);
    if (!event.success) { response.status(400).json({ error: 'Invalid delivery.' }); return; }
    const status = await deliver(event.data);
    response.status(status).json({ received: status === 200 });
  });

  return app;
}
