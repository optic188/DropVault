import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { inTransaction } from '../db/transaction.ts';
import { ApiError } from '../middleware/api-errors.ts';
import type { StockEvents } from '../offers/stock-events.ts';
import {
  expireReservationIfElapsed, findExpiredReservationIds, findReservationCards, findReservationStocks,
  getReservationQuota, insertReservation, isOfferOpen, isPlayer, lockReservationOffer, lockReservationOffers,
  readAvailableSerials, readReservationForBuyer, readStockAvailability, releaseElapsedSerialClaims, releaseReservationClaims,
} from './repository.ts';
import type { SelectedItem } from './repository.ts';

type ReservationRequest = {
  recipientId?: string;
  items: { stockId: string; selection: { mode: 'pooled'; quantity: number } | { mode: 'serials'; serials: number[] } | { mode: 'any_available' } }[];
};

export async function reserveUnits(pool: Pool, now: () => Date, ttlSeconds: number, buyerId: string, input: ReservationRequest, stockEvents: StockEvents) {
  const committed = await inTransaction(pool, async client => {
    const stocks = await findReservationStocks(client, input.items.map(item => item.stockId));
    if (stocks.length !== input.items.length) throw new ApiError(404, 'NOT_FOUND', 'Stock not found.');
    const offerId = stocks[0].offerId;
    if (stocks.some(stock => stock.offerId !== offerId)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Check the reservation items.');
    }
    const stockTypes = new Map(stocks.map(stock => [stock.id, stock.stockType]));
    if (input.items.some(item => (item.selection.mode === 'pooled') !== (stockTypes.get(item.stockId) === 'pooled'))) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'The selection does not match the stock type.');
    }
    if (input.recipientId && !await isPlayer(client, input.recipientId)) {
      throw new ApiError(400, 'INVALID_RECIPIENT', 'Choose an existing player.');
    }

    // The offer lock serializes stock and beneficiary-quota checks for this sale.
    const offer = await lockReservationOffer(client, offerId);
    const timestamp = now();
    if (!await isOfferOpen(client, offerId, timestamp)) {
      throw new ApiError(409, 'OFFER_NOT_LIVE', 'The offer is not live.');
    }
    const pooledIds = stocks.filter(stock => stock.stockType === 'pooled').map(stock => stock.id);
    const availability = pooledIds.length ? await readStockAvailability(client, pooledIds, timestamp) : new Map<string, bigint>();
    const numberedIds = stocks.filter(stock => stock.stockType === 'numbered').map(stock => stock.id);
    const selected: SelectedItem[] = [];
    let quantity = 0n;
    for (const item of input.items) {
      if (item.selection.mode === 'pooled') {
        if (BigInt(item.selection.quantity) > (availability.get(item.stockId) ?? 0n)) throw stockUnavailable();
        selected.push({ stockId: item.stockId, selection: item.selection });
        quantity += BigInt(item.selection.quantity);
        continue;
      }
      const requested = item.selection.mode === 'serials' ? item.selection.serials : null;
      const numbers = await readAvailableSerials(client, item.stockId, requested, timestamp);
      if (numbers.length !== (requested?.length ?? 1)) throw stockUnavailable();
      selected.push({ stockId: item.stockId, selection: { mode: 'serials', serials: numbers } });
      quantity += BigInt(numbers.length);
    }
    const quota = await getReservationQuota(client, input.recipientId ?? buyerId, offerId, timestamp);
    if (quota + quantity > BigInt(offer.limit)) {
      throw new ApiError(409, 'PURCHASE_LIMIT_REACHED', 'The purchase limit has been reached.');
    }

    const total = quantity * BigInt(offer.priceMinor);
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'The reservation total is too large.');
    }
    const reservationId = randomUUID();
    const expiresAt = new Date(timestamp.getTime() + ttlSeconds * 1_000);
    await releaseElapsedSerialClaims(client, numberedIds, timestamp);
    await insertReservation(client, reservationId, buyerId, input.recipientId, timestamp, expiresAt,
      total, offer.priceMinor, selected);
    return { reservationId, expiresAt: expiresAt.toISOString(), offerId, stockIds: stocks.map(stock => stock.id) };
  });
  // A delivery failure cannot undo the already committed reservation.
  void stockEvents.publish(committed.offerId, committed.stockIds)
    .catch(error => console.error('Stock update delivery failed:', error));
  return { reservationId: committed.reservationId, expiresAt: committed.expiresAt };
}

function stockUnavailable() {
  return new ApiError(409, 'STOCK_UNAVAILABLE', 'The selected stock is no longer available.');
}

export async function getReservationForBuyer(pool: Pool, now: Date, reservationId: string, buyerId: string) {
  const result = await readReservationForBuyer(pool, reservationId, buyerId, now);
  if (!result) throw new ApiError(404, 'NOT_FOUND', 'Reservation not found.');
  return { ...result, totalMinor: Number(result.totalMinor), expiresAt: result.expiresAt.replace(/(\.\d{3})000Z$/, '$1Z') };
}

export async function releaseExpiredReservations(pool: Pool, events: StockEvents, now: () => Date) {
  const ids = await findExpiredReservationIds(pool, now());
  for (const id of ids) {
    try {
      const changed = await inTransaction(pool, async client => {
        const cards = await findReservationCards(client, id);
        await lockReservationOffers(client, [...new Set(cards.map(card => card.offerId))]);
        const timestamp = now();
        if (!await expireReservationIfElapsed(client, id, timestamp)) return [];
        await releaseReservationClaims(client, id, timestamp);
        return cards;
      });
      const offers = new Map<string, string[]>();
      for (const card of changed) {
        const stockIds = offers.get(card.offerId) ?? [];
        stockIds.push(card.stockId);
        offers.set(card.offerId, stockIds);
      }
      for (const [offerId, stockIds] of offers) {
        void events.publish(offerId, stockIds).catch(error => console.error('Stock update delivery failed:', error));
      }
    } catch (error) {
      console.error('Reservation expiry failed:', error);
    }
  }
}
