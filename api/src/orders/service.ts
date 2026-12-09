import type { Pool } from 'pg';
import { toPurchaseItem } from '../purchases/service.ts';
import type { PurchaseItem } from '../purchases/service.ts';
import { readAdminOrderRows } from './repository.ts';
import type { WebhookEventRow } from './repository.ts';

type AdminOrder = {
  orderId: string; buyerId: string; ownerId: string; purchasedAt: string; totalMinor: number;
  paymentStatus: string; items: PurchaseItem[]; webhookEvents: WebhookEventRow[];
};

const compactTimestamp = (value: string) => value.replace(/(\.\d{3})000Z$/, '$1Z');

export async function listOrdersForAdmin(pool: Pool): Promise<AdminOrder[]> {
  const rows = await readAdminOrderRows(pool);
  const orders = new Map<string, AdminOrder>();
  for (const row of rows) {
    let order = orders.get(row.orderId);
    if (!order) {
      order = { orderId: row.orderId, buyerId: row.buyerId, ownerId: row.ownerId,
        purchasedAt: compactTimestamp(row.purchasedAt), totalMinor: Number(row.totalMinor),
        paymentStatus: row.paymentStatus, items: [],
        webhookEvents: row.webhookEvents.map(event => ({ ...event, receivedAt: compactTimestamp(event.receivedAt) })) };
      orders.set(row.orderId, order);
    }
    order.items.push(toPurchaseItem(row));
  }
  return [...orders.values()];
}
