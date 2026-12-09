import type { APIRequestContext } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

type SeedOffer = {
  id: string;
  name: string;
  game_id: string;
  game_name: string;
  category: string;
  price_minor: string;
  drop_opens_at: Date;
  drop_ends_at: Date;
};

type OfferAvailability = {
  id: string;
  state: string;
  remainingStock: number;
  dropOpensAt?: string;
  dropEndsAt?: string;
};

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('CAT-01 lists the seeded offers with their games, schedules and stock', async ({ database, request, serverClock }) => {
  const { rows: seedOffers } = await database.query<SeedOffer>(`
    SELECT offers.*, games.name AS game_name
    FROM offers JOIN games ON games.id = offers.game_id
    ORDER BY offers.id
  `);
  const { rows: seedInventory } = await database.query<{ offer_id: string; quantity: number }>(`
    SELECT offer_id, sum(stock_quantity)::int AS quantity FROM stocks GROUP BY offer_id
  `);
  const inventoryByOffer = new Map(seedInventory.map(card => [card.offer_id, card.quantity]));

  expect(seedOffers[0].id).toBe('demo-offer-001');
  // The first demo offer opens one minute after the seed migration's timestamp.
  const seedTime = new Date(seedOffers[0].drop_opens_at.getTime() - 60_000);
  serverClock.set(seedTime);
  await signIn(request);

  const response = await request.get('/api/offers');
  expect(response.status()).toBe(200);
  const { offers }: { offers: { gameName: string; dropOpensAt: string; dropEndsAt: string }[] } = await response.json();
  expect(offers).toHaveLength(150);
  expect(Array.from(new Set(offers.map(offer => offer.gameName))).sort()).toEqual([
    'Arena Legends', 'Neon Circuit', 'Starfall Frontier',
  ]);
  const offersWithParsedDates = offers.map(({ dropOpensAt, dropEndsAt, ...offer }) => ({
    ...offer,
    dropOpensAt: new Date(dropOpensAt),
    dropEndsAt: new Date(dropEndsAt),
  }));
  expect(offersWithParsedDates).toEqual(expect.arrayContaining(seedOffers.map(offer => ({
    id: offer.id,
    name: offer.name,
    gameId: offer.game_id,
    gameName: offer.game_name,
    category: offer.category,
    priceMinor: Number(offer.price_minor),
    dropOpensAt: offer.drop_opens_at,
    dropEndsAt: offer.drop_ends_at,
    state: offer.drop_opens_at > seedTime ? 'upcoming' : offer.drop_ends_at <= seedTime ? 'ended' : 'live',
    remainingStock: inventoryByOffer.get(offer.id),
  }))));
});

test('CAT-01 updates mixed stock at the hold deadline and respects each sale window', async ({
  database, request, serverClock,
}) => {
  const now = serverClock.now();
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES
      ('catalog-mixed', 'demo-arena', 'Mixed stock', 'bundle', 500, 10,
        $1::timestamptz - interval '1 hour', $1::timestamptz + interval '1 hour'),
      ('catalog-upcoming', 'demo-arena', 'Scheduled stock', 'skin', 500, 10,
        $1::timestamptz + interval '1 minute', $1::timestamptz + interval '1 hour'),
      ('catalog-ended', 'demo-arena', 'Ended stock', 'skin', 500, 10,
        $1::timestamptz - interval '1 hour', $1::timestamptz),
      ('catalog-fractional', 'demo-arena', 'Fractional sale window', 'skin', 500, 10,
        $1::timestamptz + interval '500 microseconds', $1::timestamptz + interval '59.9995 seconds'),
      ('catalog-sold-out', 'demo-arena', 'Sold stock', 'skin', 500, 10,
        $1::timestamptz - interval '1 hour', $1::timestamptz + interval '1 hour')
  `, [now]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES
      ('mixed-pooled', 'catalog-mixed', 'pooled', 8),
      ('mixed-numbered', 'catalog-mixed', 'numbered', 5),
      ('upcoming-pooled', 'catalog-upcoming', 'pooled', 2),
      ('ended-pooled', 'catalog-ended', 'pooled', 4),
      ('fractional-pooled', 'catalog-fractional', 'pooled', 2),
      ('sold-out-pooled', 'catalog-sold-out', 'pooled', 1);
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'mixed-numbered', generate_series(1, 5);
  `);
  await database.query(`
    INSERT INTO reservations (id, buyer_id, status, created_at, expires_at, total_minor) VALUES
      ('catalog-purchased', 'demo-player-1', 'confirmed',
        $1::timestamptz - interval '10 minutes', $1::timestamptz - interval '3 minutes', 2000),
      ('catalog-held', 'demo-player-1', 'active',
        $1::timestamptz - interval '6 minutes', $1::timestamptz + interval '1 minute', 2000),
      ('catalog-elapsed', 'demo-player-2', 'active',
        $1::timestamptz - interval '8 minutes', $1::timestamptz - interval '1 minute', 1000),
      ('catalog-released', 'demo-player-2', 'expired',
        $1::timestamptz - interval '14 minutes', $1::timestamptz - interval '7 minutes', 1500),
      ('catalog-last-purchased', 'demo-player-1', 'confirmed',
        $1::timestamptz - interval '12 minutes', $1::timestamptz - interval '5 minutes', 500)
  `, [now]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor) VALUES
      ('catalog-purchased', 'mixed-pooled', 'pooled', 2, 500),
      ('catalog-purchased', 'mixed-numbered', 'numbered', NULL, 500),
      ('catalog-held', 'mixed-pooled', 'pooled', 3, 500),
      ('catalog-held', 'mixed-numbered', 'numbered', NULL, 500),
      ('catalog-elapsed', 'mixed-pooled', 'pooled', 1, 500),
      ('catalog-elapsed', 'mixed-numbered', 'numbered', NULL, 500),
      ('catalog-released', 'mixed-pooled', 'pooled', 2, 500),
      ('catalog-released', 'mixed-numbered', 'numbered', NULL, 500),
      ('catalog-last-purchased', 'sold-out-pooled', 'pooled', 1, 500);
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES
      ('catalog-purchased', 'mixed-numbered', 1), ('catalog-purchased', 'mixed-numbered', 2),
      ('catalog-held', 'mixed-numbered', 3), ('catalog-elapsed', 'mixed-numbered', 4);
    INSERT INTO checkouts (id, reservation_id, buyer_id, status) VALUES
      ('catalog-checkout', 'catalog-purchased', 'demo-player-1', 'confirmed'),
      ('catalog-last-checkout', 'catalog-last-purchased', 'demo-player-1', 'confirmed');
  `);
  await database.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number, released_at)
    VALUES ('catalog-released', 'mixed-numbered', 3, $1::timestamptz - interval '7 minutes')
  `, [now]);
  await database.query(`
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at) VALUES
      ('catalog-order', 'catalog-purchased', 'catalog-checkout', 'demo-player-1',
        $1::timestamptz - interval '4 minutes'),
      ('catalog-last-order', 'catalog-last-purchased', 'catalog-last-checkout', 'demo-player-1',
        $1::timestamptz - interval '6 minutes')
  `, [now]);

  await signIn(request);
  const available = (id: string, state: string, remainingStock: number): OfferAvailability => ({ id, state, remainingStock });
  const ended = available('catalog-ended', 'ended', 4);
  const soldOut = available('catalog-sold-out', 'sold out', 0);
  const beforeExpiry = [available('catalog-mixed', 'live', 5), available('catalog-upcoming', 'upcoming', 2), ended, soldOut];
  await expectAvailability(request, [...beforeExpiry, {
    ...available('catalog-fractional', 'upcoming', 2),
    dropOpensAt: now.toISOString().replace(/Z$/, '500Z'),
    dropEndsAt: new Date(now.getTime() + 59_999).toISOString().replace(/Z$/, '500Z'),
  }]);

  const expiresAt = now.getTime() + 60_000;
  serverClock.set(new Date(expiresAt - 1));
  await expectAvailability(request, [...beforeExpiry, available('catalog-fractional', 'live', 2)]);

  serverClock.set(new Date(expiresAt));
  await expectAvailability(request, [
    available('catalog-mixed', 'live', 9), available('catalog-upcoming', 'live', 2), ended, soldOut,
    available('catalog-fractional', 'ended', 2),
  ]);
});

test('CAT-06 allows players to list offers and denies guests and administrators', async ({ request, playwright, apiURL }) => {
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(admin, 'admin@dropvault.test');
    const [guestResponse, adminResponse, playerResponse] = await Promise.all([
      guest.get('/api/offers'), admin.get('/api/offers'), request.get('/api/offers'),
    ]);

    expect(guestResponse.status()).toBe(401);
    expect(await guestResponse.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });
    expect(adminResponse.status()).toBe(403);
    expect(await adminResponse.json()).toEqual({ error: { code: 'FORBIDDEN', message: expect.any(String) } });
    expect(playerResponse.status()).toBe(200);
    expect(playerResponse.headers()['cache-control']).toBe('no-store');
    expect((await playerResponse.json()).offers).toHaveLength(150);
  } finally {
    await guest.dispose();
    await admin.dispose();
  }
});

async function signIn(request: APIRequestContext, email = 'player1@dropvault.test') {
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}

async function expectAvailability(request: APIRequestContext, expected: OfferAvailability[]) {
  const response = await request.get('/api/offers');
  expect(response.status()).toBe(200);
  const { offers }: { offers: OfferAvailability[] } = await response.json();
  for (const offer of expected) {
    expect(offers.find(({ id }) => id === offer.id)).toMatchObject(offer);
  }
}
