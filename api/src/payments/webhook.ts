import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../db/transaction.ts';
import { issueGiftClaim } from '../gifts/service.ts';
import { ApiError } from '../middleware/api-errors.ts';
import type { StockEvents } from '../offers/stock-events.ts';
import { findReservationCards, lockReservationOffers, releaseReservationClaims } from '../reservations/repository.ts';
import * as repo from './repository.ts';
import type { PaymentConfig } from './service.ts';

const eventSchema = z.object({
  eventId: z.string().min(1).refine(value => !value.includes('\0')),
  providerPaymentId: z.string().min(1).refine(value => !value.includes('\0')),
  type: z.enum(['succeeded', 'failed']),
}).strict();
const refundResponseSchema = z.object({
  providerRefundId: z.string().min(1).refine(value => !value.includes('\0')),
});

export type PaymentEvent = z.infer<typeof eventSchema>;

export function verifyPaymentSignature(expected: Buffer, signature: string | undefined) {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)
    || !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw new ApiError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature.');
  }
}

export function parsePaymentEvent(bytes: Buffer): PaymentEvent {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid webhook body.');
  }
  const event = eventSchema.safeParse(value);
  if (!event.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid webhook body.');
  return event.data;
}

export function createPaymentWebhookService(pool: Pool, now: () => Date, events: StockEvents, config: PaymentConfig) {
  const refundsInFlight = new Map<string, Promise<void>>();
  return (event: PaymentEvent) => processPaymentEvent(pool, now, events, config, event, refundsInFlight);
}

async function processPaymentEvent(
  pool: Pool, now: () => Date, events: StockEvents, config: PaymentConfig, event: PaymentEvent,
  refundsInFlight: Map<string, Promise<void>>,
) {
  const result = await inTransaction(pool, async client => {
    const checkout = await repo.findPayment(client, event.providerPaymentId);
    if (!checkout) throw new ApiError(404, 'NOT_FOUND', 'Payment not found.');
    const cards = await findReservationCards(client, checkout.reservationId);
    await lockReservationOffers(client, [...new Set(cards.map(card => card.offerId))]);
    const reservation = await repo.lockReservation(client, checkout.reservationId);
    const checkoutState = await repo.lockCheckout(client, checkout.checkoutId);
    if (!reservation || !checkoutState) throw new Error('Payment reservation is missing.');
    const timestamp = now();
    const active = await repo.isReservationActive(client, checkout.reservationId, timestamp);
    if (!await repo.insertEvent(client, event, timestamp)) {
      const refundStatus = await repo.readRefundStatus(client, event.providerPaymentId);
      return { refund: refundStatus !== undefined && refundStatus !== 'succeeded',
        amount: Number(reservation.amount), cards: [] as typeof cards };
    }

    let outcome = 'ignored';
    let changed = false;
    let refund = false;
    const order = await repo.findReservationOrder(client, checkout.reservationId);
    if (event.type === 'failed') {
      if (checkoutState.status !== 'confirmed' && !order) {
        const status = active ? 'failed' : 'expired';
        outcome = status;
        await repo.setCheckoutStatus(client, checkout.checkoutId, status);
      }
    } else if (order?.checkoutId === checkout.checkoutId) {
      outcome = 'already_confirmed';
    } else if (active && !order) {
      await repo.setReservationStatus(client, checkout.reservationId, 'confirmed');
      await repo.setCheckoutStatus(client, checkout.checkoutId, 'confirmed');
      const orderId = randomUUID();
      await repo.insertOrderAndReceipt(client, orderId, checkout.reservationId, checkout.checkoutId, reservation.beneficiaryId, timestamp);
      if (reservation.recipientId !== null) await issueGiftClaim(client, orderId, timestamp);
      outcome = 'confirmed';
      changed = true;
    } else {
      // Another checkout's successful payment or a late payment is returned in full.
      if (checkoutState.status !== 'confirmed') await repo.setCheckoutStatus(client, checkout.checkoutId, 'expired');
      await repo.insertPendingRefund(client, event.providerPaymentId, timestamp);
      outcome = 'refund_pending';
      refund = true;
    }
    if (reservation.status === 'active' && !active && !order) {
      await repo.setReservationStatus(client, checkout.reservationId, 'expired');
      await releaseReservationClaims(client, checkout.reservationId, timestamp);
      changed = true;
    }
    await repo.setEventOutcome(client, event.eventId, outcome);
    return { refund, amount: Number(reservation.amount), cards: changed ? cards : [] };
  });

  const offers = new Map<string, string[]>();
  for (const card of result.cards) {
    const stockIds = offers.get(card.offerId) ?? [];
    stockIds.push(card.stockId);
    offers.set(card.offerId, stockIds);
  }
  for (const [offerId, stockIds] of offers) {
    void events.publish(offerId, stockIds).catch(error => console.error('Stock update delivery failed:', error));
  }
  if (result.refund) await issueRefundOnce(pool, config, event.providerPaymentId, result.amount, refundsInFlight);
}

function issueRefundOnce(
  pool: Pool, config: PaymentConfig, paymentId: string, amountMinor: number, refundsInFlight: Map<string, Promise<void>>,
) {
  const running = refundsInFlight.get(paymentId);
  if (running) return running;
  const task = issueRefund(pool, config, paymentId, amountMinor).finally(() => refundsInFlight.delete(paymentId));
  refundsInFlight.set(paymentId, task);
  return task;
}

async function issueRefund(pool: Pool, config: PaymentConfig, paymentId: string, amountMinor: number) {
  if (!await repo.beginRefundAttempt(pool, paymentId)) return;
  let response: Response;
  try {
    response = await fetch(`${config.providerUrl}/refunds/${encodeURIComponent(paymentId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountMinor }), signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // The provider may have processed the refund before the connection failed.
    return;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status >= 400 && response.status < 500) await repo.markRefundFailed(pool, paymentId);
    return;
  }
  let body: unknown;
  try { body = await response.json(); } catch { return; }
  const refund = refundResponseSchema.safeParse(body);
  if (!refund.success) return;
  await repo.markRefundSucceeded(pool, paymentId, refund.data.providerRefundId);
}
