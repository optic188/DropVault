import type { Pool, PoolClient } from 'pg';
import { readPurchases } from './repository.ts';
import type { PurchaseItemRow } from './repository.ts';

export type PurchaseItem = { offerId: string; offerName: string; stockId: string } & (
  { stockType: 'pooled'; quantity: number } | { stockType: 'numbered'; serials: number[] }
);
export type Purchase = {
  orderId: string; purchasedAt: string; status: 'confirmed'; totalMinor: number; receiptId: string; items: PurchaseItem[];
};

export function toPurchaseItem(row: PurchaseItemRow): PurchaseItem {
  const identity = { offerId: row.offerId, offerName: row.offerName, stockId: row.stockId };
  return row.stockType === 'pooled'
    ? { ...identity, stockType: 'pooled', quantity: row.quantity! }
    : { ...identity, stockType: 'numbered', serials: row.serials };
}

export async function listPlayerPurchases(db: Pool | PoolClient, ownerId: string, orderId?: string): Promise<Purchase[]> {
  const rows = await readPurchases(db, ownerId, orderId);
  const purchases = new Map<string, Purchase>();
  for (const row of rows) {
    let purchase = purchases.get(row.orderId);
    if (!purchase) {
      purchase = { orderId: row.orderId, purchasedAt: row.purchasedAt.replace(/(\.\d{3})000Z$/, '$1Z'),
        status: 'confirmed', totalMinor: Number(row.totalMinor), receiptId: row.receiptId, items: [] };
      purchases.set(row.orderId, purchase);
    }
    purchase.items.push(toPurchaseItem(row));
  }
  return [...purchases.values()];
}
