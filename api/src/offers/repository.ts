import type { Pool } from 'pg';
import { utcIsoTimestamp } from '../db/time.ts';
import { selectStockAvailability } from '../reservations/repository.ts';

type OfferWindow = {
  dropOpensAt: string;
  dropEndsAt: string;
  hasOpened: boolean;
  hasEnded: boolean;
};

type CatalogOfferRow = OfferWindow & {
  id: string;
  name: string;
  gameId: string;
  gameName: string;
  category: OfferCategory;
  priceMinor: string;
  remainingStock: string;
};

export type OpeningBound = { microsecondInstant: string; subMicrosecondDigits: string };

export type CatalogOfferFilters = {
  q?: string;
  gameIds?: string[];
  category?: OfferCategory;
  minPriceMinor?: number;
  maxPriceMinor?: number;
  dropOpensAtFrom?: OpeningBound;
  dropOpensAtTo?: OpeningBound;
};

export type StockCountsRow = { available: string; reserved: string; sold: string };
export type StockType = 'pooled' | 'numbered';
export type OfferCategory = 'currency pack' | 'skin' | 'bundle' | 'battle pass';

type StockCard = {
  id: string;
  offerId: string;
  stockType: StockType;
  stockQuantity: number;
};

type AdminOfferRow = OfferWindow & StockCountsRow & {
  id: string;
  name: string;
  gameId: string;
  gameName: string;
};

type AdminOfferList = {
  games: { id: string; name: string }[];
  offers: AdminOfferRow[];
};

type OfferStockCountersRow = Omit<StockCard, 'offerId'> & StockCountsRow;

export type NewOffer = Pick<OfferWindow, 'dropOpensAt' | 'dropEndsAt'> & {
  gameId: string;
  name: string;
  category: OfferCategory;
  priceMinor: number;
  perPlayerLimit: number;
};

type SavedOffer = Omit<NewOffer, 'priceMinor'> & { id: string; priceMinor: string };

const offerScheduleColumns = `
  ${utcIsoTimestamp('offers.drop_opens_at')} AS "dropOpensAt",
  ${utcIsoTimestamp('offers.drop_ends_at')} AS "dropEndsAt"
`;

const offerWindowColumns = `
  ${offerScheduleColumns},
  offers.drop_opens_at <= $1::timestamptz AS "hasOpened",
  offers.drop_ends_at <= $1::timestamptz AS "hasEnded"
`;

const offerAvailability = `
  WITH stock_availability AS (${selectStockAvailability}),
  offer_availability AS (
    SELECT offer_id, sum(available) AS available, sum(reserved) AS reserved, sum(sold) AS sold
    FROM stock_availability
    GROUP BY offer_id
  )
`;

export async function openingBoundsInOrder(pool: Pool, from?: OpeningBound, to?: OpeningBound) {
  const subMicrosecondsInOrder = (from?.subMicrosecondDigits ?? '') <= (to?.subMicrosecondDigits ?? '');
  const { rows } = await pool.query<{ inOrder: boolean }>(`
    SELECT $1::timestamptz IS NULL OR $2::timestamptz IS NULL
      OR $1::timestamptz < $2::timestamptz OR ($1 = $2 AND $3::boolean) AS "inOrder"
  `, [from?.microsecondInstant, to?.microsecondInstant, subMicrosecondsInOrder]);
  return rows[0].inOrder;
}

export async function readCatalogOffers(pool: Pool, now: Date, filters: CatalogOfferFilters) {
  const { q, gameIds, category, minPriceMinor, maxPriceMinor, dropOpensAtFrom, dropOpensAtTo } = filters;
  const { rows } = await pool.query<CatalogOfferRow>(`
    ${offerAvailability}
    SELECT offers.id, offers.name, offers.game_id AS "gameId", games.name AS "gameName",
           offers.category, offers.price_minor AS "priceMinor", ${offerWindowColumns},
           coalesce(offer_availability.available, 0) AS "remainingStock"
    FROM offers
    JOIN games ON games.id = offers.game_id
    LEFT JOIN offer_availability ON offer_availability.offer_id = offers.id
    WHERE ($2::text IS NULL OR strpos(lower(offers.name), lower($2)) > 0)
      AND ($3::text[] IS NULL OR offers.game_id = ANY ($3))
      AND ($4::text IS NULL OR offers.category = $4)
      AND ($5::bigint IS NULL OR offers.price_minor >= $5)
      AND ($6::bigint IS NULL OR offers.price_minor <= $6)
      AND ($7::timestamptz IS NULL OR offers.drop_opens_at >= $7)
      AND ($8::timestamptz IS NULL OR offers.drop_opens_at <= $8)
      AND (NOT $9::boolean OR offers.drop_opens_at > $7)
    ORDER BY offers.id
  `, [
    now, q || null, gameIds, category, minPriceMinor, maxPriceMinor,
    dropOpensAtFrom?.microsecondInstant, dropOpensAtTo?.microsecondInstant,
    Boolean(dropOpensAtFrom?.subMicrosecondDigits),
  ]);
  return rows;
}

export async function readAdminOffers(pool: Pool, now: Date) {
  const { rows } = await pool.query<AdminOfferList>(`
    ${offerAvailability},
    admin_offers AS (
      SELECT offers.id, offers.name, games.id AS "gameId", games.name AS "gameName", ${offerWindowColumns},
             coalesce(offer_availability.available, 0)::text AS available,
             coalesce(offer_availability.reserved, 0)::text AS reserved,
             coalesce(offer_availability.sold, 0)::text AS sold
      FROM offers
      JOIN games ON games.id = offers.game_id
      LEFT JOIN offer_availability ON offer_availability.offer_id = offers.id
    )
    SELECT ARRAY(SELECT row_to_json(admin_offers) FROM admin_offers ORDER BY id) AS offers,
           ARRAY(SELECT json_build_object('id', id, 'name', name) FROM games ORDER BY id) AS games
  `, [now]);
  return rows[0];
}

export async function readOfferStockCounters(pool: Pool, now: Date, offerId: string) {
  const { rows } = await pool.query<{ stocks: OfferStockCountersRow[] }>(`
    WITH stock_availability AS (${selectStockAvailability})
    SELECT ARRAY(
      SELECT json_build_object(
        'id', stock_id, 'stockType', stock_type, 'stockQuantity', stock_quantity,
        'available', available::text, 'reserved', reserved::text, 'sold', sold::text
      )
      FROM stock_availability
      WHERE offer_id = offers.id
      ORDER BY stock_id
    ) AS stocks
    FROM offers WHERE id = $2
  `, [now, offerId]);
  return rows.at(0);
}

export async function insertOffer(pool: Pool, id: string, input: NewOffer) {
  const { gameId, name, category, priceMinor, dropOpensAt, dropEndsAt, perPlayerLimit } = input;
  const { rows } = await pool.query<SavedOffer>(`
    INSERT INTO offers (id, game_id, name, category, price_minor, drop_opens_at, drop_ends_at, per_player_limit)
    VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8)
    RETURNING id, game_id AS "gameId", name, category, price_minor AS "priceMinor",
              ${offerScheduleColumns}, per_player_limit AS "perPlayerLimit"
  `, [id, gameId, name, category, priceMinor, dropOpensAt, dropEndsAt, perPlayerLimit]);
  return rows[0];
}

export async function insertStock(pool: Pool, id: string, offerId: string, stockType: StockType, stockQuantity: number) {
  // The card and any serials commit together as one PostgreSQL statement.
  const { rows } = await pool.query<StockCard>(`
    WITH new_stock AS (
      INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
      VALUES ($1, $2, $3, $4)
      RETURNING id, offer_id, stock_type, stock_quantity
    ), new_serials AS (
      INSERT INTO stock_serials (stock_id, serial_number)
      SELECT stock.id, serial.number
      FROM new_stock AS stock
      CROSS JOIN LATERAL generate_series(
        1, CASE WHEN stock.stock_type = 'numbered' THEN stock.stock_quantity ELSE 0 END
      ) AS serial(number)
    )
    SELECT id, offer_id AS "offerId", stock_type AS "stockType", stock_quantity AS "stockQuantity"
    FROM new_stock
  `, [id, offerId, stockType, stockQuantity]);
  return rows[0];
}
