import type { Pool } from 'pg';
import { utcIsoTimestamp } from '../db/time.ts';
import { purchaseItemColumns, selectPurchaseItems } from '../purchases/repository.ts';
import type { PurchaseItemRow } from '../purchases/repository.ts';

export type WebhookEventRow = { eventId: string; type: string; outcome: string; receivedAt: string };
export type AdminOrderRow = PurchaseItemRow & {
  orderId: string; buyerId: string; ownerId: string; purchasedAt: string;
  totalMinor: string; paymentStatus: string; webhookEvents: WebhookEventRow[];
};

export async function readAdminOrderRows(pool: Pool) {
  const { rows } = await pool.query<AdminOrderRow>(`
    SELECT orders.id AS "orderId", reservations.buyer_id AS "buyerId", orders.owner_id AS "ownerId",
      ${utcIsoTimestamp('orders.purchased_at')} AS "purchasedAt", reservations.total_minor AS "totalMinor",
      checkouts.status AS "paymentStatus", ${purchaseItemColumns}, history.events AS "webhookEvents"
    FROM orders
    JOIN reservations ON reservations.id = orders.reservation_id
    JOIN checkouts ON checkouts.id = orders.checkout_id
    JOIN (${selectPurchaseItems}) AS items ON items.reservation_id = reservations.id
    LEFT JOIN LATERAL (
      SELECT COALESCE(json_agg(json_build_object(
        'eventId', events.event_id, 'type', events.event_type, 'outcome', events.outcome,
        'receivedAt', ${utcIsoTimestamp('events.received_at')}
      ) ORDER BY events.received_at, events.event_id), '[]'::json) AS events
      FROM payment_webhook_events AS events WHERE events.provider_payment_id = checkouts.provider_payment_id
    ) AS history ON true
    ORDER BY orders.purchased_at DESC, orders.id, items.stock_id
  `);
  return rows;
}
