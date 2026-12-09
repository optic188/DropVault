import { request } from './client';

export type PurchasedItem = {
  offerId: string;
  offerName: string;
  stockId: string;
} & ({ stockType: 'pooled'; quantity: number } | { stockType: 'numbered'; serials: number[] });

export interface Purchase {
  orderId: string;
  purchasedAt: string;
  status: 'confirmed';
  totalMinor: number;
  receiptId: string;
  items: PurchasedItem[];
}

export interface GiftDelivery {
  orderId: string;
  claimPath: string;
  expiresAt: string;
}

export function isPurchase(value: unknown): value is Purchase {
  if (!value || typeof value !== 'object') return false;
  const purchase = value as Record<string, unknown>;
  return isId(purchase.orderId) && isTimestamp(purchase.purchasedAt)
    && purchase.status === 'confirmed' && isNonNegativeInteger(purchase.totalMinor)
    && isId(purchase.receiptId) && Array.isArray(purchase.items) && purchase.items.every(isPurchasedItem);
}

export async function listPurchases(signal: AbortSignal): Promise<Purchase[]> {
  const response = await request('/api/purchases', { signal });
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'purchases' in payload
    && Array.isArray(payload.purchases) && payload.purchases.every(isPurchase)) return payload.purchases;
  throw new Error('The server returned an invalid purchase list.');
}

export async function claimGift(token: string, signal: AbortSignal): Promise<Purchase> {
  const response = await request('/api/gifts/claim', { method: 'POST', body: { token }, signal });
  const payload: unknown = await response.json();
  if (isPurchase(payload)) return payload;
  throw new Error('The server returned an invalid purchase.');
}

export async function listGiftInbox(signal: AbortSignal): Promise<GiftDelivery[]> {
  const response = await request('/api/gifts/inbox', { signal });
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'gifts' in payload
    && Array.isArray(payload.gifts) && payload.gifts.every(isGiftDelivery)) return payload.gifts;
  throw new Error('The server returned an invalid gift inbox.');
}

function isGiftDelivery(value: unknown): value is GiftDelivery {
  if (!value || typeof value !== 'object') return false;
  const gift = value as Record<string, unknown>;
  if (!isId(gift.orderId) || !isTimestamp(gift.expiresAt) || typeof gift.claimPath !== 'string'
    || !gift.claimPath.startsWith('/gifts/claim#token=')) return false;
  const fragment = gift.claimPath.slice('/gifts/claim#'.length);
  return Boolean(new URLSearchParams(fragment).get('token'));
}

export function isPurchasedItem(value: unknown): value is PurchasedItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (!isId(item.offerId) || !isId(item.offerName) || !isId(item.stockId)) return false;
  if (item.stockType === 'pooled') return isPositiveInteger(item.quantity);
  return item.stockType === 'numbered' && Array.isArray(item.serials) && item.serials.every(isPositiveInteger);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}
