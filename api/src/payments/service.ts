import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { inTransaction } from '../db/transaction.ts';
import { ApiError } from '../middleware/api-errors.ts';
import { findReservationCards, lockReservationOffers } from '../reservations/repository.ts';
import * as repo from './repository.ts';
import type { Checkout } from './repository.ts';

export type PaymentConfig = {
  providerUrl: string;
  webhookSecret: string;
  apiBaseUrl: () => string;
  webBaseUrl: () => string;
};

export function createPaymentService(pool: Pool, now: () => Date, config: PaymentConfig) {
  const creating = new Map<string, Promise<string>>();
  async function createProviderSession(checkout: Checkout): Promise<string> {
    let task = creating.get(checkout.checkoutId);
    if (!task) {
      task = (async () => {
        const response = await fetch(`${config.providerUrl}/sessions/${encodeURIComponent(checkout.checkoutId)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reservationId: checkout.reservationId, amountMinor: Number(checkout.amountMinor),
            webhookUrl: `${config.apiBaseUrl()}/api/checkouts/webhook`,
            returnUrl: `${config.webBaseUrl()}/checkout/${encodeURIComponent(checkout.reservationId)}`,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error('Provider did not create the payment session.');
        const result = await response.json() as { providerPaymentId?: unknown; checkoutUrl?: unknown };
        if (result.providerPaymentId !== checkout.checkoutId || typeof result.checkoutUrl !== 'string') {
          throw new Error('Provider returned an invalid session.');
        }
        await repo.saveCheckoutUrl(pool, checkout.checkoutId, result.checkoutUrl);
        return result.checkoutUrl;
      })().finally(() => creating.delete(checkout.checkoutId));
      creating.set(checkout.checkoutId, task);
    }
    return task;
  }

  function recoverProviderSession(checkout: Checkout) {
    if (checkout.active && checkout.status === 'in_progress' && !checkout.checkoutUrl && !creating.has(checkout.checkoutId)) {
      void createProviderSession(checkout).catch(() => undefined);
    }
  }

  async function startCheckout(buyerId: string, key: string, reservationId: string) {
    const outcome = await inTransaction(pool, async client => {
      // Same buyer and key must serialize even when they name different offers.
      await repo.lockKey(client, buyerId, key);
      const existing = await repo.findCheckoutByKey(client, buyerId, key, now());
      if (existing) {
        if (existing.reservationId !== reservationId) {
          throw new ApiError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'This idempotency key belongs to another reservation.');
        }
        return { checkout: existing, created: false };
      }
      if (!await repo.ownsReservation(client, reservationId, buyerId)) {
        throw new ApiError(404, 'NOT_FOUND', 'Reservation not found.');
      }
      const cards = await findReservationCards(client, reservationId);
      await lockReservationOffers(client, [...new Set(cards.map(card => card.offerId))]);
      const reservation = await repo.lockReservation(client, reservationId, buyerId);
      if (!reservation) throw new ApiError(404, 'NOT_FOUND', 'Reservation not found.');
      const timestamp = now();
      if (!await repo.isReservationActive(client, reservationId, timestamp)) {
        throw new ApiError(409, 'RESERVATION_EXPIRED', 'The reservation is no longer active.');
      }
      let checkout = await repo.findInProgressCheckout(client, reservationId, reservation.amount);
      const created = !checkout;
      if (!checkout) {
        const checkoutId = randomUUID();
        await repo.insertCheckout(client, checkoutId, reservationId, buyerId, timestamp);
        checkout = { checkoutId, reservationId, status: 'in_progress', checkoutUrl: null,
          amountMinor: reservation.amount, active: true };
      }
      await repo.insertKey(client, buyerId, key, checkout.checkoutId);
      return { checkout, created };
    });
    const checkout = outcome.checkout;
    if (outcome.created && !checkout.checkoutUrl && checkout.active && checkout.status === 'in_progress') {
      try {
        checkout.checkoutUrl = await createProviderSession(checkout);
      } catch {
        throw new ApiError(500, 'INTERNAL_ERROR', 'The payment session could not be created. Retry with the same key.');
      }
    }
    // The provider call is outside the transaction: expiry or a webhook can win meanwhile.
    const current = await readCheckout(buyerId, checkout.checkoutId);
    return { created: outcome.created, body: {
      checkoutId: current.checkoutId, status: current.status,
      ...(current.checkoutUrl ? { checkoutUrl: current.checkoutUrl } : {}),
    } };
  }

  async function readCheckout(buyerId: string, checkoutId: string) {
    const row = await repo.readCheckout(pool, buyerId, checkoutId);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Checkout not found.');
    // Sample time after PostgreSQL returns, preserving its microsecond deadline.
    const timestampMicros = BigInt(now().getTime()) * 1_000n;
    const beforeDeadline = row.expiresAtMicros === 'infinity' ||
      (row.expiresAtMicros !== '-infinity' && timestampMicros < BigInt(row.expiresAtMicros));
    const active = row.reservationStatus === 'active' && beforeDeadline;
    const expired = row.reservationStatus === 'expired' || (row.reservationStatus === 'active' && !beforeDeadline);
    const status = expired && ['in_progress', 'failed'].includes(row.status) ? 'expired' : row.status;
    recoverProviderSession({ checkoutId: row.checkoutId, reservationId: row.reservationId,
      status, checkoutUrl: row.checkoutUrl, amountMinor: row.amountMinor, active });
    return { checkoutId: row.checkoutId, reservationId: row.reservationId, status,
      ...(row.checkoutUrl ? { checkoutUrl: row.checkoutUrl } : {}),
      ...(row.orderId ? { orderId: row.orderId } : {}), ...(row.refundStatus ? { refundStatus: row.refundStatus } : {}) };
  }
  return { startCheckout, readCheckout };
}
