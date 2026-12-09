import { randomUUID } from 'node:crypto';
import { DatabaseError } from 'pg';
import type { Pool } from 'pg';
import { ApiError } from '../middleware/api-errors.ts';
import { readNumberedStockSerials } from '../reservations/repository.ts';
import {
  insertOffer, insertStock, openingBoundsInOrder, readAdminOffers, readCatalogOffers, readOfferStockCounters,
} from './repository.ts';
import type { CatalogOfferFilters, NewOffer, StockCountsRow, StockType } from './repository.ts';

type CatalogFilters = CatalogOfferFilters & { state?: ReturnType<typeof getSaleState> };
const invalidDateCodes = new Set(['22007', '22008', '22009']);

export async function listCatalogOffers(pool: Pool, now: () => Date, filters: CatalogFilters) {
  const { dropOpensAtFrom, dropOpensAtTo, state } = filters;
  try {
    if ((dropOpensAtFrom || dropOpensAtTo) && !await openingBoundsInOrder(pool, dropOpensAtFrom, dropOpensAtTo)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Use opening times with the lower bound at or before the upper bound.');
    }

    const observedAt = now();
    const rows = await readCatalogOffers(pool, observedAt, filters);
    const offers = rows.map(({ hasOpened, hasEnded, priceMinor, remainingStock, ...offer }) => {
      const available = Number(remainingStock);
      return {
        ...offer,
        priceMinor: Number(priceMinor),
        state: getSaleState(hasOpened, hasEnded, available),
        remainingStock: available,
      };
    }).filter(offer => state === undefined || offer.state === state);
    return { observedAt, offers };
  } catch (error) {
    if (error instanceof DatabaseError && invalidDateCodes.has(error.code ?? '')) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Use valid opening times for the catalog.');
    }
    throw error;
  }
}

export async function listAdminOffers(pool: Pool, now: Date) {
  const { offers, games } = await readAdminOffers(pool, now);
  return {
    offers: offers.map(({ gameId, gameName, hasOpened, hasEnded, available, reserved, sold, ...offer }) => {
      const stock = stockCounts({ available, reserved, sold });
      return {
        ...offer,
        game: { id: gameId, name: gameName },
        state: getSaleState(hasOpened, hasEnded, stock.available),
        stock,
      };
    }),
    games,
  };
}

export async function listOfferStocks(pool: Pool, now: Date, offerId: string) {
  const result = await readOfferStockCounters(pool, now, offerId);
  if (!result) throw offerNotFound();

  const stocks = result.stocks.map(({ id, stockType, stockQuantity, available }) => ({
    id,
    offerId,
    stockType,
    stockQuantity,
    available: Number(available),
  }));
  return { offerId, stocks };
}

export async function listStockSerials(pool: Pool, now: Date, stockId: string, buyerId: string) {
  const result = await readNumberedStockSerials(pool, now, stockId, buyerId);
  if (!result) throw new ApiError(404, 'NOT_FOUND', 'Stock not found.');
  return { stockId, serials: result.serials };
}

export async function listAdminOfferStocks(pool: Pool, now: Date, offerId: string) {
  const result = await readOfferStockCounters(pool, now, offerId);
  if (!result) throw offerNotFound();

  const stocks = result.stocks.map(({ available, reserved, sold, ...stock }) => ({
    ...stock,
    offerId,
    ...stockCounts({ available, reserved, sold }),
  }));
  return { offerId, stocks };
}

export async function createOffer(pool: Pool, input: NewOffer) {
  try {
    const offer = await insertOffer(pool, randomUUID(), input);
    return { ...offer, priceMinor: Number(offer.priceMinor) };
  } catch (error) {
    if (error instanceof DatabaseError) {
      if (error.constraint === 'offers_game_id_fkey') {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Choose an existing game.');
      }
      if (error.constraint === 'offers_check' || invalidDateCodes.has(error.code ?? '')) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Use valid sale times with the end after the opening.');
      }
    }
    throw error;
  }
}

export async function createStock(pool: Pool, offerId: string, stockType: StockType, stockQuantity: number) {
  try {
    const card = await insertStock(pool, randomUUID(), offerId, stockType, stockQuantity);
    return { ...card, available: card.stockQuantity, reserved: 0, sold: 0 };
  } catch (error) {
    if (error instanceof DatabaseError && error.constraint === 'stocks_offer_id_fkey') throw offerNotFound();
    throw error;
  }
}

function stockCounts({ available, reserved, sold }: StockCountsRow) {
  return { available: Number(available), reserved: Number(reserved), sold: Number(sold) };
}

function offerNotFound() {
  return new ApiError(404, 'NOT_FOUND', 'Offer not found.');
}

function getSaleState(hasOpened: boolean, hasEnded: boolean, available: number) {
  if (!hasOpened) return 'upcoming';
  if (hasEnded) return 'ended';
  return available === 0 ? 'sold out' : 'live';
}
