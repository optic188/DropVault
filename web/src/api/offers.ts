import { readServerTime, request } from './client';

export const offerCategories = ['currency pack', 'skin', 'bundle', 'battle pass'] as const;
export const offerStates = ['upcoming', 'live', 'sold out', 'ended'] as const;

export interface CatalogOffer {
  id: string;
  name: string;
  gameId: string;
  gameName: string;
  category: (typeof offerCategories)[number];
  priceMinor: number;
  dropOpensAt: string;
  dropEndsAt: string;
  state: (typeof offerStates)[number];
  remainingStock: number;
}

export interface OfferFilters {
  q?: string;
  gameIds?: readonly string[];
  category?: CatalogOffer['category'];
  minPriceMinor?: number;
  maxPriceMinor?: number;
  state?: CatalogOffer['state'];
  dropOpensAtFrom?: string;
  dropOpensAtTo?: string;
}

export interface OfferServerClockSample {
  serverTimeMs: number;
  requestStartedAtMs: number;
  timeOriginMs: number;
}

export interface OfferStock {
  id: string;
  offerId: string;
  stockType: 'pooled' | 'numbered';
  stockQuantity: number;
  available: number;
}

export interface StockAvailability {
  stockId: string;
  available: number;
}

export function readStockEvent(type: 'stock.snapshot' | 'stock.updated', data: string, offerId: string): StockAvailability[] | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return;
  }
  if (!payload || typeof payload !== 'object' || !('offerId' in payload) || payload.offerId !== offerId) return;
  if (type === 'stock.updated') return isStockAvailability(payload) ? [payload] : undefined;
  if (!('stocks' in payload) || !Array.isArray(payload.stocks) || !payload.stocks.every(isStockAvailability)) return;
  const ids = new Set(payload.stocks.map(stock => stock.stockId));
  return ids.size === payload.stocks.length ? payload.stocks : undefined;
}

function isStockAvailability(value: unknown): value is StockAvailability {
  if (!value || typeof value !== 'object') return false;
  const stock = value as Partial<Record<keyof StockAvailability, unknown>>;
  return typeof stock.stockId === 'string' && stock.stockId.length > 0
    && typeof stock.available === 'number' && Number.isSafeInteger(stock.available) && stock.available >= 0;
}

export type SerialState = 'free' | 'reserved_by_me' | 'reserved_by_other' | 'sold';

export interface StockSerial {
  serialNumber: number;
  state: SerialState;
}

export async function listOffers(signal: AbortSignal, filters: OfferFilters = {}): Promise<{
  offers: CatalogOffer[]; filtered: boolean; serverClock?: OfferServerClockSample;
}> {
  const search = new URLSearchParams();
  const q = filters.q?.trim();
  if (q) search.set('q', q);
  for (const id of filters.gameIds ?? []) search.append('gameIds', id);
  if (filters.category) search.set('category', filters.category);
  if (filters.minPriceMinor !== undefined) search.set('minPriceMinor', String(filters.minPriceMinor));
  if (filters.maxPriceMinor !== undefined) search.set('maxPriceMinor', String(filters.maxPriceMinor));
  if (filters.state) search.set('state', filters.state);
  if (filters.dropOpensAtFrom) search.set('dropOpensAtFrom', filters.dropOpensAtFrom);
  if (filters.dropOpensAtTo) search.set('dropOpensAtTo', filters.dropOpensAtTo);

  const query = search.toString();
  const requestStartedAtMs = performance.now();
  const timeOriginMs = performance.timeOrigin;
  const response = await request(query ? `/api/offers?${query}` : '/api/offers', { signal });
  const serverTimeMs = readServerTime(response);
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'offers' in payload
    && Array.isArray(payload.offers) && payload.offers.every(isCatalogOffer)) {
    return {
      offers: payload.offers, filtered: Boolean(query),
      serverClock: serverTimeMs === undefined ? undefined : { serverTimeMs, requestStartedAtMs, timeOriginMs },
    };
  }

  throw new Error('The server returned an invalid offer list.');
}

export async function listOfferStocks(offerId: string, signal: AbortSignal): Promise<OfferStock[]> {
  const response = await request(`/api/offers/${encodeURIComponent(offerId)}/stocks`, { signal });
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'offerId' in payload && payload.offerId === offerId
    && 'stocks' in payload && Array.isArray(payload.stocks) && payload.stocks.every(stock => isOfferStock(stock, offerId))) {
    return payload.stocks;
  }

  throw new Error('The server returned an invalid offer stock list.');
}

export async function listStockSerials(stockId: string, signal: AbortSignal): Promise<StockSerial[]> {
  const response = await request(`/api/stocks/${encodeURIComponent(stockId)}/serials`, { signal });
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'stockId' in payload && payload.stockId === stockId
    && 'serials' in payload && Array.isArray(payload.serials)
    && payload.serials.every((serial: unknown, index: number, serials: unknown[]) => {
      const previous = serials[index - 1];
      return isStockSerial(serial) && (index === 0
        || (isStockSerial(previous) && serial.serialNumber > previous.serialNumber));
    })) {
    return payload.serials;
  }

  throw new Error('The server returned an invalid serial list.');
}

function isStockSerial(value: unknown): value is StockSerial {
  if (!value || typeof value !== 'object') return false;
  const serial = value as Partial<Record<keyof StockSerial, unknown>>;
  return typeof serial.serialNumber === 'number' && Number.isSafeInteger(serial.serialNumber)
    && serial.serialNumber > 0
    && (serial.state === 'free' || serial.state === 'reserved_by_me'
      || serial.state === 'reserved_by_other' || serial.state === 'sold');
}

function isOfferStock(value: unknown, offerId: string): value is OfferStock {
  if (!value || typeof value !== 'object') return false;
  const stock = value as Partial<Record<keyof OfferStock, unknown>>;
  return typeof stock.id === 'string' && stock.id.length > 0
    && stock.offerId === offerId
    && (stock.stockType === 'pooled' || stock.stockType === 'numbered')
    && typeof stock.stockQuantity === 'number' && Number.isSafeInteger(stock.stockQuantity) && stock.stockQuantity > 0
    && typeof stock.available === 'number' && Number.isSafeInteger(stock.available)
    && stock.available >= 0 && stock.available <= stock.stockQuantity;
}

function isCatalogOffer(value: unknown): value is CatalogOffer {
  if (!value || typeof value !== 'object') return false;
  const offer = value as Partial<Record<keyof CatalogOffer, unknown>>;
  return typeof offer.id === 'string'
    && typeof offer.name === 'string'
    && typeof offer.gameId === 'string'
    && typeof offer.gameName === 'string'
    && offerCategories.some(category => category === offer.category)
    && Number.isInteger(offer.priceMinor)
    && typeof offer.dropOpensAt === 'string'
    && typeof offer.dropEndsAt === 'string'
    && offerStates.some(state => state === offer.state)
    && Number.isInteger(offer.remainingStock);
}
