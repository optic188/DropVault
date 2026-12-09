import { request } from './client';
import { isPurchasedItem } from './purchases';
import type { PurchasedItem } from './purchases';

export interface AdminWebhookEvent {
  eventId: string;
  type: 'succeeded' | 'failed';
  outcome: string;
  receivedAt: string;
}

export interface AdminOrder {
  orderId: string;
  buyerId: string;
  ownerId: string;
  purchasedAt: string;
  totalMinor: number;
  paymentStatus: string;
  items: PurchasedItem[];
  webhookEvents: AdminWebhookEvent[];
}

export async function listAdminOrders(signal: AbortSignal): Promise<AdminOrder[]> {
  const response = await request('/api/admin/orders', { signal });
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object' && 'orders' in payload
    && Array.isArray(payload.orders) && payload.orders.every(isAdminOrder)) return payload.orders;
  throw new Error('The server returned an invalid order list.');
}

function isAdminOrder(value: unknown): value is AdminOrder {
  if (!value || typeof value !== 'object') return false;
  const order = value as Record<string, unknown>;
  return isText(order.orderId) && isText(order.buyerId) && isText(order.ownerId)
    && isTimestamp(order.purchasedAt) && typeof order.totalMinor === 'number'
    && Number.isSafeInteger(order.totalMinor) && order.totalMinor >= 0 && isText(order.paymentStatus)
    && Array.isArray(order.items) && order.items.every(isPurchasedItem)
    && Array.isArray(order.webhookEvents) && order.webhookEvents.every(isWebhookEvent);
}

function isWebhookEvent(value: unknown): value is AdminWebhookEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return isText(event.eventId) && (event.type === 'succeeded' || event.type === 'failed')
    && isText(event.outcome) && isTimestamp(event.receivedAt);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
