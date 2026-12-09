import type { Pool, PoolClient } from 'pg';
import { utcIsoTimestamp } from '../db/time.ts';

export type PurchaseItemRow = {
  offerId: string; offerName: string; stockId: string; stockType: 'pooled' | 'numbered';
  quantity: number | null; serials: number[];
};

export type PurchaseRow = PurchaseItemRow & {
  orderId: string; purchasedAt: string; totalMinor: string; receiptId: string;
};

// Both player history and Back office use the same reservation selections.
export const selectPurchaseItems = `
  SELECT items.reservation_id, offers.id AS offer_id, offers.name AS offer_name,
    stocks.id AS stock_id, items.stock_type, items.quantity,
    ARRAY(SELECT serial_number FROM reservation_item_serials AS selected
      WHERE selected.reservation_id = items.reservation_id AND selected.stock_id = items.stock_id
      ORDER BY serial_number) AS serials
  FROM reservation_items AS items
  JOIN stocks ON stocks.id = items.stock_id
  JOIN offers ON offers.id = stocks.offer_id
`;

export const purchaseItemColumns = `
  items.offer_id AS "offerId", items.offer_name AS "offerName", items.stock_id AS "stockId",
  items.stock_type AS "stockType", items.quantity, items.serials
`;

export async function readPurchases(db: Pool | PoolClient, ownerId: string, orderId?: string) {
  const { rows } = await db.query<PurchaseRow>(`
    SELECT orders.id AS "orderId", ${utcIsoTimestamp('orders.purchased_at')} AS "purchasedAt",
      reservations.total_minor AS "totalMinor", receipts.id AS "receiptId", ${purchaseItemColumns}
    FROM orders
    JOIN receipts ON receipts.order_id = orders.id
    JOIN reservations ON reservations.id = orders.reservation_id
    JOIN (${selectPurchaseItems}) AS items ON items.reservation_id = reservations.id
    WHERE orders.owner_id = $1 AND ($2::text IS NULL OR orders.id = $2)
    ORDER BY orders.purchased_at DESC, orders.id, items.stock_id`, [ownerId, orderId ?? null]);
  return rows;
}
