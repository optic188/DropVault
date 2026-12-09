import type { Pool, PoolClient } from 'pg';
import { utcIsoTimestamp } from '../db/time.ts';

const occupiedSerialClaims = `
  occupying_reservations AS (
    SELECT id, status, buyer_id FROM reservations
    WHERE status = 'confirmed' OR (status = 'active' AND expires_at > $1::timestamptz)
  ),
  occupied_serials AS (
    SELECT claims.stock_id, claims.serial_number, reservations.status, reservations.buyer_id
    FROM reservation_item_serials AS claims
    JOIN occupying_reservations AS reservations ON reservations.id = claims.reservation_id
    WHERE claims.released_at IS NULL
  )
`;

// Inventory counters for each card at $1 (timestamptz), for use in the same statement as the offer read.
export const selectStockAvailability = `
  WITH ${occupiedSerialClaims},
  pooled_counts AS (
    SELECT items.stock_id,
           sum(items.quantity) FILTER (WHERE reservations.status = 'active') AS reserved,
           sum(items.quantity) FILTER (WHERE reservations.status = 'confirmed') AS sold
    FROM reservation_items AS items
    JOIN occupying_reservations AS reservations ON reservations.id = items.reservation_id
    WHERE items.stock_type = 'pooled'
    GROUP BY items.stock_id
  ),
  numbered_counts AS (
    SELECT serials.stock_id,
           count(*) FILTER (WHERE occupied.status IS NULL) AS available,
           count(*) FILTER (WHERE occupied.status = 'active') AS reserved,
           count(*) FILTER (WHERE occupied.status = 'confirmed') AS sold
    FROM stock_serials AS serials
    LEFT JOIN occupied_serials AS occupied
      ON occupied.stock_id = serials.stock_id AND occupied.serial_number = serials.serial_number
    GROUP BY serials.stock_id
  )
  SELECT stocks.id AS stock_id, stocks.offer_id, stocks.stock_type, stocks.stock_quantity,
         CASE stocks.stock_type
           WHEN 'pooled' THEN greatest(stocks.stock_quantity - coalesce(pooled.reserved, 0) - coalesce(pooled.sold, 0), 0)
           ELSE coalesce(numbered.available, 0)
         END AS available,
         coalesce(pooled.reserved, numbered.reserved, 0) AS reserved,
         coalesce(pooled.sold, numbered.sold, 0) AS sold
  FROM stocks
  LEFT JOIN pooled_counts AS pooled ON pooled.stock_id = stocks.id
  LEFT JOIN numbered_counts AS numbered ON numbered.stock_id = stocks.id
`;

type SerialState = 'free' | 'reserved_by_me' | 'reserved_by_other' | 'sold';

export async function readNumberedStockSerials(pool: Pool, now: Date, stockId: string, buyerId: string) {
  const { rows } = await pool.query<{ serials: { serialNumber: number; state: SerialState }[] }>(`
    WITH ${occupiedSerialClaims}
    SELECT ARRAY(
      SELECT json_build_object(
        'serialNumber', serials.serial_number,
        'state', CASE
          WHEN occupied.status = 'confirmed' THEN 'sold'
          WHEN occupied.buyer_id = $3 THEN 'reserved_by_me'
          WHEN occupied.status = 'active' THEN 'reserved_by_other'
          ELSE 'free'
        END
      )
      FROM stock_serials AS serials
      LEFT JOIN occupied_serials AS occupied
        ON occupied.stock_id = serials.stock_id AND occupied.serial_number = serials.serial_number
      WHERE serials.stock_id = stocks.id
      ORDER BY serials.serial_number
    ) AS serials
    FROM stocks
    WHERE stocks.id = $2 AND stocks.stock_type = 'numbered'
  `, [now, stockId, buyerId]);
  return rows.at(0);
}

export type ReservationStock = { id: string; offerId: string; stockType: 'pooled' | 'numbered' };

export async function findReservationStocks(client: PoolClient, ids: string[]) {
  const { rows } = await client.query<ReservationStock>(`
    SELECT id, offer_id AS "offerId", stock_type AS "stockType" FROM stocks WHERE id = ANY($1::text[])
  `, [ids]);
  return rows;
}

export async function lockReservationOffer(client: PoolClient, offerId: string) {
  const { rows } = await client.query<{ priceMinor: string; limit: number }>(`
    SELECT price_minor AS "priceMinor", per_player_limit AS "limit" FROM offers WHERE id = $1 FOR UPDATE
  `, [offerId]);
  return rows[0];
}

export async function isOfferOpen(client: PoolClient, offerId: string, now: Date) {
  const { rows } = await client.query<{ open: boolean }>(`
    SELECT drop_opens_at <= $2::timestamptz AND drop_ends_at > $2::timestamptz AS open FROM offers WHERE id = $1
  `, [offerId, now]);
  return rows[0].open;
}

export async function isPlayer(client: PoolClient, userId: string) {
  const { rowCount } = await client.query("SELECT id FROM users WHERE id = $1 AND role = 'player'", [userId]);
  return rowCount === 1;
}

export async function getReservationQuota(client: PoolClient, beneficiaryId: string, offerId: string, now: Date) {
  const { rows } = await client.query<{ quantity: string }>(`
    SELECT coalesce(sum(CASE WHEN items.stock_type = 'pooled' THEN items.quantity ELSE (
      SELECT count(*) FROM reservation_item_serials AS selected
      WHERE selected.reservation_id = items.reservation_id AND selected.stock_id = items.stock_id
        AND selected.released_at IS NULL
    ) END), 0)::text AS quantity
    FROM reservations
    JOIN reservation_items AS items ON items.reservation_id = reservations.id
    JOIN stocks ON stocks.id = items.stock_id
    WHERE reservations.beneficiary_id = $1 AND stocks.offer_id = $2
      AND (reservations.status = 'confirmed' OR (reservations.status = 'active' AND reservations.expires_at > $3))
  `, [beneficiaryId, offerId, now]);
  return BigInt(rows[0].quantity);
}

export async function readStockAvailability(client: PoolClient, stockIds: string[], now: Date) {
  const { rows } = await client.query<{ stockId: string; available: string }>(`
    WITH stock_availability AS (${selectStockAvailability})
    SELECT stock_id AS "stockId", available::text FROM stock_availability WHERE stock_id = ANY($2::text[])
  `, [now, stockIds]);
  return new Map(rows.map(row => [row.stockId, BigInt(row.available)]));
}

export async function readAvailableSerials(client: PoolClient, stockId: string, requested: number[] | null, now: Date) {
  const { rows } = await client.query<{ serialNumber: number }>(`
    WITH ${occupiedSerialClaims}
    SELECT serials.serial_number AS "serialNumber"
    FROM stock_serials AS serials
    LEFT JOIN occupied_serials AS occupied
      ON occupied.stock_id = serials.stock_id AND occupied.serial_number = serials.serial_number
    WHERE serials.stock_id = $2 AND occupied.stock_id IS NULL
      AND ($3::int[] IS NULL OR serials.serial_number = ANY($3))
    ORDER BY serials.serial_number LIMIT $4
  `, [now, stockId, requested, requested?.length ?? 1]);
  return rows.map(row => row.serialNumber);
}

export async function releaseElapsedSerialClaims(client: PoolClient, stockIds: string[], now: Date) {
  await client.query(`
    UPDATE reservation_item_serials AS claims SET released_at = $1
    FROM reservations
    WHERE claims.reservation_id = reservations.id AND claims.stock_id = ANY($2::text[])
      AND claims.released_at IS NULL
      AND (reservations.status = 'expired' OR (reservations.status = 'active' AND reservations.expires_at <= $1))
  `, [now, stockIds]);
}

export async function findExpiredReservationIds(pool: Pool, now: Date) {
  const { rows } = await pool.query<{ id: string }>(`
    SELECT id FROM reservations WHERE status = 'active' AND expires_at <= $1 ORDER BY expires_at, id
  `, [now]);
  return rows.map(row => row.id);
}

export async function findReservationCards(client: PoolClient, reservationId: string) {
  const { rows } = await client.query<{ offerId: string; stockId: string }>(`
    SELECT stocks.offer_id AS "offerId", items.stock_id AS "stockId"
    FROM reservation_items AS items JOIN stocks ON stocks.id = items.stock_id
    WHERE items.reservation_id = $1 ORDER BY stocks.offer_id, items.stock_id
  `, [reservationId]);
  return rows;
}

export async function lockReservationOffers(client: PoolClient, offerIds: string[]) {
  await client.query('SELECT id FROM offers WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [offerIds]);
}

export async function expireReservationIfElapsed(client: PoolClient, reservationId: string, now: Date) {
  const result = await client.query(`
    UPDATE reservations SET status = 'expired'
    WHERE id = $1 AND status = 'active' AND expires_at <= $2 RETURNING id
  `, [reservationId, now]);
  return result.rowCount === 1;
}

export async function releaseReservationClaims(client: PoolClient, reservationId: string, now: Date) {
  await client.query(`
    UPDATE reservation_item_serials SET released_at = $2
    WHERE reservation_id = $1 AND released_at IS NULL
  `, [reservationId, now]);
}

export type SelectedItem = { stockId: string; selection: { mode: 'pooled'; quantity: number } | { mode: 'serials'; serials: number[] } };

export async function insertReservation(
  client: PoolClient, reservationId: string, buyerId: string, recipientId: string | undefined,
  now: Date, expiresAt: Date, totalMinor: bigint, priceMinor: string, items: SelectedItem[],
) {
  await client.query(`
    INSERT INTO reservations (id, buyer_id, recipient_id, created_at, expires_at, total_minor)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [reservationId, buyerId, recipientId ?? null, now, expiresAt, totalMinor.toString()]);
  for (const item of items) {
    const type = item.selection.mode === 'pooled' ? 'pooled' : 'numbered';
    const quantity = item.selection.mode === 'pooled' ? item.selection.quantity : null;
    await client.query(`
      INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
      VALUES ($1, $2, $3, $4, $5)
    `, [reservationId, item.stockId, type, quantity, priceMinor]);
    if (item.selection.mode === 'serials') {
      await client.query(`
        INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
        SELECT $1, $2, serial FROM unnest($3::int[]) AS serial
      `, [reservationId, item.stockId, item.selection.serials]);
    }
  }
}

export async function readReservationForBuyer(pool: Pool, reservationId: string, buyerId: string, now: Date) {
  const { rows } = await pool.query<{
    reservationId: string; totalMinor: string; expiresAt: string; status: string;
    items: { stockId: string; stockType: string; unitPriceMinor: number; quantity?: number; serials?: number[] }[];
  }>(`
    SELECT reservations.id AS "reservationId", reservations.total_minor AS "totalMinor",
      ${utcIsoTimestamp('reservations.expires_at')} AS "expiresAt",
      CASE WHEN reservations.status = 'active' AND reservations.expires_at <= $3 THEN 'expired'
           ELSE reservations.status END AS status,
      ARRAY(SELECT json_build_object('stockId', items.stock_id, 'stockType', items.stock_type,
                                    'unitPriceMinor', items.unit_price_minor)::jsonb ||
        CASE WHEN items.stock_type = 'pooled' THEN json_build_object('quantity', items.quantity)::jsonb
             ELSE json_build_object('serials', ARRAY(SELECT serial_number FROM reservation_item_serials AS serials
               WHERE serials.reservation_id = items.reservation_id AND serials.stock_id = items.stock_id
               ORDER BY serial_number))::jsonb END
        FROM reservation_items AS items WHERE items.reservation_id = reservations.id ORDER BY items.stock_id) AS items
    FROM reservations WHERE reservations.id = $1 AND reservations.buyer_id = $2
  `, [reservationId, buyerId, now]);
  return rows[0];
}
