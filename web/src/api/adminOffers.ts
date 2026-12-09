import { request } from './client';
import type { CatalogOffer } from './offers';

export interface AdminGame {
  id: string;
  name: string;
}

interface StockCounts {
  available: number;
  reserved: number;
  sold: number;
}

export interface AdminOffer {
  id: string;
  name: string;
  game: AdminGame;
  dropOpensAt: string;
  dropEndsAt: string;
  state: CatalogOffer['state'];
  stock: StockCounts;
}

interface AdminOfferList {
  offers: AdminOffer[];
  games: AdminGame[];
}

export interface NewOffer {
  gameId: string;
  name: string;
  category: CatalogOffer['category'];
  priceMinor: number;
  dropOpensAt: string;
  dropEndsAt: string;
  perPlayerLimit: number;
}

export interface CreatedOffer extends NewOffer {
  id: string;
}

export interface NewStockCard {
  stockType: 'pooled' | 'numbered';
  stockQuantity: number;
}

export interface AdminStockCard extends NewStockCard, StockCounts {
  id: string;
  offerId: string;
}

export async function listAdminOffers(signal: AbortSignal): Promise<AdminOfferList> {
  const response = await request('/api/admin/offers', { signal });
  const result: AdminOfferList = await response.json();
  if (!Array.isArray(result?.offers) || !Array.isArray(result?.games)) {
    throw new Error('The server returned an invalid admin offer list.');
  }
  return result;
}

export async function listAdminOfferStocks(offerId: string, signal: AbortSignal): Promise<AdminStockCard[]> {
  const response = await request(`/api/admin/offers/${encodeURIComponent(offerId)}/stocks`, { signal });
  const result: { offerId: string; stocks: AdminStockCard[] } = await response.json();
  if (result?.offerId !== offerId || !Array.isArray(result.stocks)) {
    throw new Error('The server returned an invalid stock card list.');
  }
  return result.stocks;
}

export async function createOffer(body: NewOffer): Promise<CreatedOffer> {
  const response = await request('/api/offers', { method: 'POST', body });
  const result: CreatedOffer = await response.json();
  if (typeof result?.id !== 'string' || typeof result.name !== 'string') {
    throw new Error('The server returned an invalid created offer.');
  }
  return result;
}

export async function createStockCard(offerId: string, body: NewStockCard): Promise<AdminStockCard> {
  const response = await request(`/api/offers/${encodeURIComponent(offerId)}/stocks`, { method: 'POST', body });
  return response.json();
}
