import type { APIRequestContext, APIResponse } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

const offerInput = {
  gameId: 'demo-arena',
  name: 'Midnight offer',
  category: 'skin',
  priceMinor: 2499,
  dropOpensAt: '2026-12-08T11:00:00.123456+01:00',
  dropEndsAt: '2026-12-08T10:00:00.123457Z',
  perPlayerLimit: 2,
};

const savedOffer = { ...offerInput, dropOpensAt: '2026-12-08T10:00:00.123456Z' };

type StockCounts = { available: number; reserved: number; sold: number };
type StockCard = StockCounts & { id: string; offerId: string; stockType: 'pooled' | 'numbered'; stockQuantity: number };
type AdminOffer = {
  id: string;
  name: string;
  game: { id: string; name: string };
  dropOpensAt: string;
  dropEndsAt: string;
  state: string;
  stock: StockCounts;
};

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('ADM-01 creates an offer and both stock types with exact schedules and serials', async ({
  database, request, playwright, apiURL,
}) => {
  await database.query("INSERT INTO games (id, name) VALUES ('empty-game', 'Empty game')");
  await signIn(request, 'admin');

  const initial = await request.get('/api/admin/offers');
  expect(initial.status()).toBe(200);
  const { offers: initialOffers, games } = await initial.json();
  expect(initialOffers).toHaveLength(150);
  expect(games).toEqual(expect.arrayContaining([
    { id: 'demo-arena', name: 'Arena Legends' },
    { id: 'demo-circuit', name: 'Neon Circuit' },
    { id: 'demo-frontier', name: 'Starfall Frontier' },
    { id: 'empty-game', name: 'Empty game' },
  ]));
  expect(games).toHaveLength(4);
  expect(initialOffers).not.toContainEqual(expect.objectContaining({ game: { id: 'empty-game', name: 'Empty game' } }));

  const create = await request.post('/api/offers', { data: offerInput });
  expect(create.status()).toBe(201);
  const created: typeof savedOffer & { id: string } = await create.json();
  expect(created).toEqual({ id: expect.any(String), ...savedOffer });
  const { id } = created;

  const stored = await database.query(`
    SELECT game_id AS "gameId", name, category, price_minor::int AS "priceMinor",
           drop_opens_at = $2::timestamptz AS "openingMatches",
           drop_ends_at = $3::timestamptz AS "endingMatches", per_player_limit AS "perPlayerLimit"
    FROM offers WHERE id = $1
  `, [id, offerInput.dropOpensAt, offerInput.dropEndsAt]);
  expect(stored.rows).toEqual([{
    gameId: offerInput.gameId,
    name: offerInput.name,
    category: offerInput.category,
    priceMinor: offerInput.priceMinor,
    perPlayerLimit: offerInput.perPlayerLimit,
    openingMatches: true,
    endingMatches: true,
  }]);

  const path = `/api/offers/${id}/stocks`;
  const detailPath = `/api/admin/offers/${id}/stocks`;
  const emptyDetail = await request.get(detailPath);
  expect(emptyDetail.status()).toBe(200);
  expect(await emptyDetail.json()).toEqual({ offerId: id, stocks: [] });

  const pooledResponse = await request.post(path, { data: { stockType: 'pooled', stockQuantity: 5 } });
  expect(pooledResponse.status()).toBe(201);
  const pooled: StockCard = await pooledResponse.json();
  expect(pooled.id).toMatch(/.+/);
  expect(pooled).toEqual(stockCard(pooled.id, id, 'pooled', 5, [5, 0, 0]));

  const numberedResponse = await request.post(path, { data: { stockType: 'numbered', stockQuantity: 3 } });
  expect(numberedResponse.status()).toBe(201);
  const numbered: StockCard = await numberedResponse.json();
  expect(numbered.id).toMatch(/.+/);
  expect(numbered).toEqual(stockCard(numbered.id, id, 'numbered', 3, [3, 0, 0]));
  expect(numbered.id).not.toBe(pooled.id);

  const serials = await database.query(`
    SELECT stock_id, serial_number FROM stock_serials
    WHERE stock_id IN ($1, $2) ORDER BY stock_id, serial_number
  `, [pooled.id, numbered.id]);
  expect(serials.rows).toEqual([
    { stock_id: numbered.id, serial_number: 1 },
    { stock_id: numbered.id, serial_number: 2 },
    { stock_id: numbered.id, serial_number: 3 },
  ]);
  const detail = await request.get(detailPath);
  expect(detail.status()).toBe(200);
  const savedStock = await detail.json();
  expect(savedStock).toEqual({ offerId: id, stocks: expect.arrayContaining([pooled, numbered]) });
  expect(savedStock.stocks).toHaveLength(2);

  const operatorList = await request.get('/api/admin/offers');
  expect(operatorList.status()).toBe(200);
  const operator: { offers: AdminOffer[] } = await operatorList.json();
  expect(operator.offers.find(offer => offer.id === id)).toEqual({
    id,
    name: savedOffer.name,
    game: { id: 'demo-arena', name: 'Arena Legends' },
    dropOpensAt: savedOffer.dropOpensAt,
    dropEndsAt: savedOffer.dropEndsAt,
    state: 'upcoming',
    stock: counts([8, 0, 0]),
  });

  const player = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(player, 'player');
    const catalog = await player.get('/api/offers');
    expect(catalog.status()).toBe(200);
    const { offers }: { offers: { id: string }[] } = await catalog.json();
    expect(offers.find(offer => offer.id === id)).toEqual({
      id,
      gameId: 'demo-arena',
      gameName: 'Arena Legends',
      name: savedOffer.name,
      category: savedOffer.category,
      priceMinor: savedOffer.priceMinor,
      dropOpensAt: savedOffer.dropOpensAt,
      dropEndsAt: savedOffer.dropEndsAt,
      state: 'upcoming',
      remainingStock: 8,
    });
  } finally {
    await player.dispose();
  }
});

test('ADM-01 preserves PostgreSQL instants when time zone offsets cross ISO year boundaries', async ({ request }) => {
  await signIn(request, 'admin');

  for (const [dropOpensAt, dropEndsAt, openingUtc, endingUtc] of [
    ['0001-01-01T00:00:00.123456+01:00', '0001-01-01T00:00:00.123457+01:00',
      '0000-12-31T23:00:00.123456Z', '0000-12-31T23:00:00.123457Z'],
    ['9999-12-31T23:00:00.123456-01:00', '9999-12-31T23:00:00.123457-01:00',
      '+010000-01-01T00:00:00.123456Z', '+010000-01-01T00:00:00.123457Z'],
  ]) {
    const data = { ...offerInput, dropOpensAt, dropEndsAt };
    const response = await request.post('/api/offers', { data });
    expect(response.status()).toBe(201);
    expect(await response.json()).toEqual({
      ...data, id: expect.any(String), dropOpensAt: openingUtc, dropEndsAt: endingUtc,
    });
  }
});

test('ADM-01 validates offer and stock inputs and rejects unknown resources', async ({ database, request }) => {
  await signIn(request, 'admin');
  const { rows: before } = await readInventorySize(database);

  const invalidOffers = [
    { gameId: 'missing-game' },
    { gameId: 'demo\0arena' },
    { name: '   ' },
    { name: 'Invalid\0name' },
    { category: 'unsupported' },
    { priceMinor: -1 },
    { priceMinor: Number.MAX_SAFE_INTEGER + 1 },
    { perPlayerLimit: 2_147_483_648 },
    { dropOpensAt: '2026-12-08T10:00:00' },
    { dropOpensAt: '0000-01-01T10:00:00Z' },
    { dropOpensAt: '2026-12-08T10:00:00+16:00' },
    { dropEndsAt: '2026-12-08T10:00:00.123456Z' },
    { dropEndsAt: '2026-12-08T10:00:00.123455Z' },
  ];
  for (const change of invalidOffers) {
    const response = await request.post('/api/offers', { data: { ...offerInput, ...change } });
    await expectError(response, 400, 'VALIDATION_ERROR');
  }
  const malformed = {
    data: '{"stockType":',
    headers: { 'content-type': 'application/json' },
  };
  await expectError(await request.post('/api/offers', malformed), 400, 'VALIDATION_ERROR');

  const invalidStocks = [
    { stockType: 'other', stockQuantity: 3 },
    { stockType: 'pooled', stockQuantity: 0 },
    { stockType: 'numbered', stockQuantity: 1.5 },
    { stockType: 'pooled', stockQuantity: 2_147_483_648 },
    { stockType: 'pooled', stockQuantity: '3' },
  ];
  for (const data of invalidStocks) {
    const response = await request.post('/api/offers/demo-offer-001/stocks', { data });
    await expectError(response, 400, 'VALIDATION_ERROR');
  }
  await expectError(await request.post('/api/offers/demo-offer-001/stocks', malformed), 400, 'VALIDATION_ERROR');

  await expectError(await request.get('/api/admin/offers/missing-offer/stocks'), 404, 'NOT_FOUND');
  await expectError(await request.get('/api/admin/offers/%00/stocks'), 400, 'VALIDATION_ERROR');
  await expectError(await request.get('/api/admin/offers/%ZZ/stocks'), 400, 'VALIDATION_ERROR');
  const invalidId = await request.post('/api/offers/%00/stocks', {
    data: { stockType: 'pooled', stockQuantity: 3 },
  });
  await expectError(invalidId, 400, 'VALIDATION_ERROR');
  const missing = await request.post('/api/offers/missing-offer/stocks', {
    data: { stockType: 'numbered', stockQuantity: 3 },
  });
  await expectError(missing, 404, 'NOT_FOUND');
  expect((await readInventorySize(database)).rows).toEqual(before);
});

test('ADM-01 rolls back the card if generating a later serial fails', async ({ database, request }) => {
  await signIn(request, 'admin');
  const { rows: before } = await readInventorySize(database);
  await database.query(`
    CREATE FUNCTION fail_second_serial() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.serial_number = 2 THEN
        RAISE EXCEPTION 'fixture failure generating the second serial';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER fail_second_serial BEFORE INSERT ON stock_serials
    FOR EACH ROW EXECUTE FUNCTION fail_second_serial();
  `);

  const response = await request.post('/api/offers/demo-offer-001/stocks', {
    data: { stockType: 'numbered', stockQuantity: 3 },
  });
  await expectError(response, 500, 'INTERNAL_ERROR');
  expect((await readInventorySize(database)).rows).toEqual(before);
});

test('ADM-02 reads the exact inventory vectors until and at expiry across both admin routes', async ({
  database, request, serverClock,
}) => {
  await seedCounterOffers(database);
  await signIn(request, 'admin');
  await expectCounters(request, [5, 0, 0], [3, 0, 0], [8, 0, 0]);

  const firstExpiry = new Date(serverClock.now().getTime() + 7 * 60_000);
  await seedHold(database, 'counter-hold-1', serverClock.now(), firstExpiry, 2, 1);
  await expectCounters(request, [3, 2, 0], [2, 1, 0], [5, 3, 0]);

  serverClock.set(new Date(serverClock.now().getTime() + 60_000));
  await confirmFirstHold(database, serverClock.now());
  await expectCounters(request, [3, 0, 2], [2, 0, 1], [5, 0, 3]);

  const secondExpiry = new Date(serverClock.now().getTime() + 7 * 60_000);
  await seedHold(database, 'counter-hold-2', serverClock.now(), secondExpiry, 1, 2);
  await expectCounters(request, [2, 1, 2], [1, 1, 1], [3, 2, 3]);

  serverClock.set(new Date(secondExpiry.getTime() - 1));
  await expectCounters(request, [2, 1, 2], [1, 1, 1], [3, 2, 3]);
  serverClock.set(secondExpiry);
  await expectCounters(request, [3, 0, 2], [2, 0, 1], [5, 0, 3]);
});

test('ADM-04 protects all four offers routes before reading data or applying changes', async ({
  database, request: guest, playwright, apiURL,
}) => {
  const player = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(player, 'player');
    await signIn(admin, 'admin');
    const { rows: before } = await readInventorySize(database);
    for (const { actor, status, code } of [
      { actor: guest, status: 401, code: 'UNAUTHENTICATED' },
      { actor: player, status: 403, code: 'FORBIDDEN' },
    ]) {
      await expectError(await actor.get('/api/admin/offers'), status, code);
      await expectError(await actor.get('/api/admin/offers/demo-offer-001/stocks'), status, code);
      await expectError(await actor.post('/api/offers', { data: offerInput }), status, code);
      const createStock = '/api/offers/demo-offer-001/stocks';
      await expectError(await actor.post(createStock, { data: { stockType: 'numbered', stockQuantity: 3 } }), status, code);
      await expectError(await actor.post('/api/offers', {
        data: '{"gameId":',
        headers: { 'content-type': 'application/json' },
      }), status, code);
      expect((await readInventorySize(database)).rows).toEqual(before);
    }

    expect((await admin.get('/api/admin/offers')).status()).toBe(200);
    expect((await admin.get('/api/admin/offers/demo-offer-001/stocks')).status()).toBe(200);
    const create = await admin.post('/api/offers', { data: offerInput });
    expect(create.status()).toBe(201);
    const { id } = await create.json();
    const stock = await admin.post(`/api/offers/${id}/stocks`, { data: { stockType: 'numbered', stockQuantity: 2 } });
    expect(stock.status()).toBe(201);
  } finally {
    await player.dispose();
    await admin.dispose();
  }
});

type CountTuple = [number, number, number];

function counts([available, reserved, sold]: CountTuple): StockCounts {
  return { available, reserved, sold };
}

function stockCard(id: string, offerId: string, stockType: StockCard['stockType'], stockQuantity: number, stock: CountTuple) {
  return { id, offerId, stockType, stockQuantity, ...counts(stock) };
}

async function signIn(request: APIRequestContext, role: 'admin' | 'player') {
  const email = role === 'admin' ? 'admin@dropvault.test' : 'player1@dropvault.test';
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}

async function expectError(response: APIResponse, status: number, code: string) {
  expect(response.status()).toBe(status);
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
}

function readInventorySize(database: Pool) {
  return database.query(`
    SELECT (SELECT count(*) FROM offers) AS offers,
           (SELECT count(*) FROM stocks) AS stocks,
           (SELECT count(*) FROM stock_serials) AS serials
  `);
}

const counterWindow = {
  dropOpensAt: '2026-12-08T09:00:00.123456Z',
  dropEndsAt: '2026-12-08T13:00:00.123456Z',
};

async function seedCounterOffers(database: Pool) {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('counter-main', 'demo-arena', 'Main offer', 'skin', 500, 10, $1, $2),
           ('counter-control', 'demo-arena', 'Control offer', 'skin', 500, 10, $1, $2)
  `, [counterWindow.dropOpensAt, counterWindow.dropEndsAt]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES
      ('counter-pooled', 'counter-main', 'pooled', 5),
      ('counter-numbered', 'counter-main', 'numbered', 3),
      ('counter-control-pooled', 'counter-control', 'pooled', 4);
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'counter-numbered', generate_series(1, 3);
  `);
}

async function seedHold(database: Pool, id: string, createdAt: Date, expiresAt: Date, quantity: number, serial: number) {
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ($1, 'demo-player-1', $2, $3, $4)
  `, [id, createdAt, expiresAt, (quantity + 1) * 500]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ($1, 'counter-pooled', 'pooled', $2, 500), ($1, 'counter-numbered', 'numbered', NULL, 500)
  `, [id, quantity]);
  await database.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ($1, 'counter-numbered', $2)
  `, [id, serial]);
}

async function confirmFirstHold(database: Pool, confirmedAt: Date) {
  await database.query(`
    UPDATE reservations SET status = 'confirmed' WHERE id = 'counter-hold-1';
    INSERT INTO checkouts (id, reservation_id, buyer_id, status)
    VALUES ('counter-checkout', 'counter-hold-1', 'demo-player-1', 'confirmed');
  `);
  await database.query(`
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
    VALUES ('counter-order', 'counter-hold-1', 'counter-checkout', 'demo-player-1', $1)
  `, [confirmedAt]);
}

async function expectCounters(request: APIRequestContext, pooled: CountTuple, numbered: CountTuple, total: CountTuple) {
  const [detail, controlDetail, list] = await Promise.all([
    request.get('/api/admin/offers/counter-main/stocks'),
    request.get('/api/admin/offers/counter-control/stocks'),
    request.get('/api/admin/offers'),
  ]);
  expect(detail.status()).toBe(200);
  expect(controlDetail.status()).toBe(200);
  expect(list.status()).toBe(200);
  const result = await detail.json();
  expect(result).toEqual({
    offerId: 'counter-main',
    stocks: expect.arrayContaining([
      stockCard('counter-pooled', 'counter-main', 'pooled', 5, pooled),
      stockCard('counter-numbered', 'counter-main', 'numbered', 3, numbered),
    ]),
  });
  expect(result.stocks).toHaveLength(2);
  expect(await controlDetail.json()).toEqual({
    offerId: 'counter-control',
    stocks: [stockCard('counter-control-pooled', 'counter-control', 'pooled', 4, [4, 0, 0])],
  });

  const { offers }: { offers: AdminOffer[] } = await list.json();
  const common = { game: { id: 'demo-arena', name: 'Arena Legends' }, ...counterWindow, state: 'live' };
  expect(offers.find(offer => offer.id === 'counter-main')).toEqual({
    id: 'counter-main', name: 'Main offer', ...common, stock: counts(total),
  });
  expect(offers.find(offer => offer.id === 'counter-control')).toEqual({
    id: 'counter-control', name: 'Control offer', ...common, stock: counts([4, 0, 0]),
  });
}
