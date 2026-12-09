import type { APIRequestContext, APIResponse } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

type CatalogStock = { id: string; remainingStock: number };
type OfferStock = {
  id: string;
  offerId: string;
  stockType: 'pooled' | 'numbered';
  stockQuantity: number;
  available: number;
};

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('CAT-07 reads the selected offer stocks and matches the filtered catalog through expiry', async ({
  database, request, serverClock,
}) => {
  const now = serverClock.now();
  const expiresAt = new Date(now.getTime() + 60_000);

  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES
      ('cat07-target', 'demo-arena', 'CAT-07 stock target', 'bundle', 500, 10,
       '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z'),
      ('cat07-other', 'demo-circuit', 'CAT-07 stock other', 'bundle', 500, 10,
       '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z');

    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('cat07-numbered', 'cat07-target', 'numbered', 3), ('cat07-pooled', 'cat07-target', 'pooled', 7),
           ('cat07-other-pooled', 'cat07-other', 'pooled', 11);

    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'cat07-numbered', generate_series(1, 3);
  `);
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('cat07-hold', 'demo-player-2', $1::timestamptz, $2::timestamptz, 1500);
  `, [now, expiresAt]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('cat07-hold', 'cat07-pooled', 'pooled', 2, 500), ('cat07-hold', 'cat07-numbered', 'numbered', NULL, 500);

    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ('cat07-hold', 'cat07-numbered', 1);
  `);

  await signIn(request);
  const search = new URLSearchParams({ q: 'CAT-07 stock' });
  expect((await readCatalog(request, search)).map(offer => offer.id).sort()).toEqual(['cat07-other', 'cat07-target']);

  search.set('gameIds', 'demo-arena');
  const offers = await readCatalog(request, search);
  expect(offers.map(offer => offer.id)).toEqual(['cat07-target']);
  const [selectedOffer] = offers;
  expect(selectedOffer.remainingStock).toBe(7);

  const heldStocks: OfferStock[] = [
    { id: 'cat07-numbered', offerId: selectedOffer.id, stockType: 'numbered', stockQuantity: 3, available: 2 },
    { id: 'cat07-pooled', offerId: selectedOffer.id, stockType: 'pooled', stockQuantity: 7, available: 5 },
  ];
  await expectStocks(request, selectedOffer, heldStocks);

  serverClock.set(expiresAt);
  const [refreshedOffer] = await readCatalog(request, search);
  expect(refreshedOffer.remainingStock).toBe(10);
  const releasedStocks = heldStocks.map(stock => ({ ...stock, available: stock.stockQuantity }));
  await expectStocks(request, refreshedOffer, releasedStocks);
});

test('CAT-07 returns an empty stock list for a known offer and NOT_FOUND for an unknown offer', async ({ database, request }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('cat07-empty', 'demo-arena', 'CAT-07 empty', 'bundle', 0, 1, '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z');
  `);
  await signIn(request);

  const empty = await request.get('/api/offers/cat07-empty/stocks');
  expect(empty.status()).toBe(200);
  expect(await empty.json()).toEqual({ offerId: 'cat07-empty', stocks: [] });

  await expectError(await request.get('/api/offers/cat07-unknown/stocks'), 404, 'NOT_FOUND');
  await expectError(await request.get('/api/offers/%00/stocks'), 400, 'VALIDATION_ERROR');
});

test('CAT-06 admits only players to the selected offer stocks', async ({ request, playwright, apiURL }) => {
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(admin, 'admin@dropvault.test');

    await expectStocks(request, { id: 'demo-offer-001', remainingStock: 60 }, [
      { id: 'demo-offer-001-numbered', offerId: 'demo-offer-001', stockType: 'numbered', stockQuantity: 10, available: 10 },
      { id: 'demo-offer-001-pooled', offerId: 'demo-offer-001', stockType: 'pooled', stockQuantity: 50, available: 50 },
    ]);

    for (const offerId of ['demo-offer-001', 'cat07-unknown']) {
      await expectError(await guest.get(`/api/offers/${offerId}/stocks`), 401, 'UNAUTHENTICATED');
      await expectError(await admin.get(`/api/offers/${offerId}/stocks`), 403, 'FORBIDDEN');
    }
  } finally {
    await guest.dispose();
    await admin.dispose();
  }
});

async function signIn(request: APIRequestContext, email = 'player1@dropvault.test') {
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}

async function readCatalog(request: APIRequestContext, search: URLSearchParams) {
  const response = await request.get(`/api/offers?${search}`);
  expect(response.status()).toBe(200);
  const { offers }: { offers: CatalogStock[] } = await response.json();
  return offers;
}

async function expectStocks(request: APIRequestContext, offer: CatalogStock, stocks: OfferStock[]) {
  const response = await request.get(`/api/offers/${offer.id}/stocks`);
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  const body: { offerId: string; stocks: OfferStock[] } = await response.json();
  expect({ ...body, stocks: body.stocks.toSorted((first, second) => first.id.localeCompare(second.id)) })
    .toEqual({ offerId: offer.id, stocks });
  expect(body.stocks.reduce((total, stock) => total + stock.available, 0)).toBe(offer.remainingStock);
}

async function expectError(response: APIResponse, status: number, code: string) {
  expect(response.status()).toBe(status);
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
}
