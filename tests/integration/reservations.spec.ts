import type { APIRequestContext, APIResponse } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('reserve-offer', 'demo-arena', 'Reservation offer', 'skin', 500, 10,
      '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('reserve-pool', 'reserve-offer', 'pooled', 5), ('reserve-numbers', 'reserve-offer', 'numbered', 3);
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'reserve-numbers', generate_series(1, 3);
  `);
});

test('RES-01 RES-02 creates and reads a pooled hold with its original deadline', async ({ request, serverClock }) => {
  await signIn(request);
  const response = await request.post('/api/reservations', {
    data: { items: [{ stockId: 'reserve-pool', selection: { mode: 'pooled', quantity: 2 } }] },
  });
  expect(response.status()).toBe(201);
  const result = await response.json();
  expect(result).toEqual({ reservationId: expect.any(String), expiresAt: '2026-12-08T10:07:00.000Z' });

  const read = await request.get(`/api/reservations/${result.reservationId}`);
  expect(read.status()).toBe(200);
  expect(read.headers()['x-dropvault-server-time']).toBe(serverClock.now().toISOString());
  expect(await read.json()).toEqual({
    reservationId: result.reservationId,
    items: [{ stockId: 'reserve-pool', stockType: 'pooled', unitPriceMinor: 500, quantity: 2 }],
    totalMinor: 1000, status: 'active', expiresAt: result.expiresAt,
  });
  serverClock.set(new Date(result.expiresAt));
  const expired = await request.get(`/api/reservations/${result.reservationId}`);
  expect(expired.status()).toBe(200);
  expect(expired.headers()['x-dropvault-server-time']).toBe(result.expiresAt);
  expect(await expired.json()).toMatchObject({ status: 'expired', expiresAt: result.expiresAt });
});

test('RES-04 INV-05 holds mixed cards atomically and rejects a partly unavailable selection', async ({ request, database }) => {
  await signIn(request);
  const mixed = { items: [
    { stockId: 'reserve-pool', selection: { mode: 'pooled', quantity: 2 } },
    { stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [2, 1] } },
  ] };
  const created = await request.post('/api/reservations', { data: mixed });
  expect(created.status()).toBe(201);
  const { reservationId, expiresAt } = await created.json();
  const read = await request.get(`/api/reservations/${reservationId}`);
  expect(read.status()).toBe(200);
  expect(await read.json()).toEqual({
    reservationId, expiresAt, totalMinor: 2000, status: 'active',
    items: [
      { stockId: 'reserve-numbers', stockType: 'numbered', unitPriceMinor: 500, serials: [1, 2] },
      { stockId: 'reserve-pool', stockType: 'pooled', unitPriceMinor: 500, quantity: 2 },
    ],
  });

  const rejected = await request.post('/api/reservations', { data: { items: [
    { stockId: 'reserve-pool', selection: { mode: 'pooled', quantity: 1 } },
    { stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [2, 3] } },
  ] } });
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toMatchObject({ error: { code: 'STOCK_UNAVAILABLE' } });
  await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 4) }), 409, 'STOCK_UNAVAILABLE');
  const stock = await request.get('/api/offers/reserve-offer/stocks');
  expect(await stock.json()).toEqual({ offerId: 'reserve-offer', stocks: [
    { id: 'reserve-numbers', offerId: 'reserve-offer', stockType: 'numbered', stockQuantity: 3, available: 1 },
    { id: 'reserve-pool', offerId: 'reserve-offer', stockType: 'pooled', stockQuantity: 5, available: 3 },
  ] });
  expect((await database.query("SELECT id FROM reservations WHERE buyer_id = 'demo-player-1'")).rowCount).toBe(1);
});

test.describe('RES-01 configured lifetime', () => {
  test.use({ reservationTtlSeconds: 30 });
  test('uses the configured deadline over HTTP', async ({ request }) => {
    await signIn(request);
    const response = await request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
    expect(response.status()).toBe(201);
    const { reservationId, expiresAt } = await response.json();
    expect(expiresAt).toBe('2026-12-08T10:00:30.000Z');
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ expiresAt });
  });
});

test('RES-06 rejects invalid bodies, mismatched cards, mixed offers and invalid recipients without effects', async ({ request, database }) => {
  await signIn(request);
  const invalid = [
    { items: [] },
    pooled('reserve-pool', 0),
    pooled('reserve-pool', -1),
    { items: [{ stockId: 'reserve-pool', selection: { mode: 'pooled', quantity: 2_147_483_648 } }] },
    { items: [{ stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [1, 1] } }] },
    { items: [{ stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [] } }] },
    { items: [{ stockId: 'reserve-pool', selection: { mode: 'any_available' } }] },
    { items: [{ stockId: 'reserve-numbers', selection: { mode: 'pooled', quantity: 1 } }] },
    { items: [pooledItem('reserve-pool', 1), pooledItem('reserve-pool', 1)] },
    { items: [pooledItem('reserve-pool', 1), pooledItem('demo-offer-001-pooled', 1)] },
  ];
  for (const data of invalid) await expectError(await request.post('/api/reservations', { data }), 400, 'VALIDATION_ERROR');
  await expectError(await request.post('/api/reservations', { data: pooled('missing-stock', 1) }), 404, 'NOT_FOUND');
  for (const recipientId of ['missing-player', 'demo-admin']) {
    await expectError(await request.post('/api/reservations', { data: { ...pooled('reserve-pool', 1), recipientId } }), 400, 'INVALID_RECIPIENT');
  }
  await expectError(await request.post('/api/reservations', {
    headers: { 'content-type': 'application/json' }, data: '{"items":',
  }), 400, 'VALIDATION_ERROR');
  expect((await database.query('SELECT id FROM reservations')).rowCount).toBe(0);
  expect((await database.query('SELECT stock_id FROM reservation_item_serials')).rowCount).toBe(0);
});

test('INV-03 INV-04 selects one free serial and rejects held and sold serials', async ({ request, playwright, apiURL, database }) => {
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    const first = await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'any_available' }) });
    expect(first.status()).toBe(201);
    const firstId = (await first.json()).reservationId;
    expect(await (await request.get(`/api/reservations/${firstId}`)).json()).toMatchObject({
      items: [{ stockId: 'reserve-numbers', stockType: 'numbered', unitPriceMinor: 500, serials: [1] }],
    });
    await expectError(await other.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [1] }) }), 409, 'STOCK_UNAVAILABLE');
    const sold = await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [2] }) });
    expect(sold.status()).toBe(201);
    await database.query("UPDATE reservations SET status = 'confirmed' WHERE id = $1", [(await sold.json()).reservationId]);
    await expectError(await other.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [2] }) }), 409, 'STOCK_UNAVAILABLE');
    const third = await other.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'any_available' }) });
    expect(third.status()).toBe(201);
    expect(await (await other.get(`/api/reservations/${(await third.json()).reservationId}`)).json()).toMatchObject({
      items: [{ stockId: 'reserve-numbers', serials: [3] }],
    });
    await expectError(await other.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'any_available' }) }), 409, 'STOCK_UNAVAILABLE');
    const serials = await request.get('/api/stocks/reserve-numbers/serials');
    expect(await serials.json()).toEqual({ stockId: 'reserve-numbers', serials: [
      { serialNumber: 1, state: 'reserved_by_me' }, { serialNumber: 2, state: 'sold' },
      { serialNumber: 3, state: 'reserved_by_other' },
    ] });
  } finally { await other.dispose(); }
});

test('RES-05 RES-07 protects creation and reads, including expired cookies', async ({ request, playwright, apiURL, serverClock, database }) => {
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const other = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const response = await request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
    expect(response.status()).toBe(201);
    const { reservationId } = await response.json();
    const path = `/api/reservations/${reservationId}`;
    const foreign = await other.get(path);
    const missing = await other.get('/api/reservations/missing-reservation');
    await expectError(foreign, 404, 'NOT_FOUND');
    await expectError(missing, 404, 'NOT_FOUND');
    expect(await foreign.json()).toEqual(await missing.json());
    for (const [actor, status, code] of [[guest, 401, 'UNAUTHENTICATED'], [admin, 403, 'FORBIDDEN']] as const) {
      await expectError(await actor.get(path), status, code);
      await expectError(await actor.post('/api/reservations', { data: pooled('reserve-pool', 1) }), status, code);
    }
    const cookie = (await request.storageState()).cookies[0];
    const adminCookie = (await admin.storageState()).cookies[0];
    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const adminHeaders = { cookie: `${adminCookie.name}=${adminCookie.value}` };
    serverClock.set(new Date(serverClock.now().getTime() + 8 * 60 * 60_000));
    await expectError(await guest.get(path, { headers }), 401, 'UNAUTHENTICATED');
    await expectError(await guest.post('/api/reservations', { headers, data: pooled('reserve-pool', 1) }), 401, 'UNAUTHENTICATED');
    await expectError(await guest.get(path, { headers: adminHeaders }), 401, 'UNAUTHENTICATED');
    await expectError(await guest.post('/api/reservations', { headers: adminHeaders, data: pooled('reserve-pool', 1) }), 401, 'UNAUTHENTICATED');
    expect((await database.query('SELECT id FROM reservations')).rowCount).toBe(1);
  } finally { await Promise.all([guest.dispose(), other.dispose(), admin.dispose()]); }
});

test('RES-02 keeps a confirmed reservation confirmed after its original deadline', async ({ request, serverClock, database }) => {
  await signIn(request);
  const created = await request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
  expect(created.status()).toBe(201);
  const { reservationId, expiresAt } = await created.json();
  await database.query("UPDATE reservations SET status = 'confirmed' WHERE id = $1", [reservationId]);
  serverClock.set(new Date(expiresAt));
  const read = await request.get(`/api/reservations/${reservationId}`);
  expect(await read.json()).toMatchObject({ status: 'confirmed', expiresAt });
});

test('RES-02 returns the exact deadline already stored in PostgreSQL', async ({ request, database }) => {
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('microsecond-reservation', 'demo-player-1', '2026-12-08T09:00:00Z', '2026-12-08T10:07:00.123456Z', 500);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('microsecond-reservation', 'reserve-pool', 'pooled', 1, 500);
  `);
  await signIn(request);
  const response = await request.get('/api/reservations/microsecond-reservation');
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'active', expiresAt: '2026-12-08T10:07:00.123456Z' });
});

test('RES-02 preserves UTC deadlines across ISO year boundaries', async ({ request, database }) => {
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor) VALUES
      ('early-deadline', 'demo-player-1', '0001-01-01T00:00:00+01:00'::timestamptz - interval '1 day',
        '0001-01-01T00:00:00.123456+01:00', 0),
      ('late-deadline', 'demo-player-1', '9999-12-31T23:00:00-01:00'::timestamptz - interval '1 day',
        '9999-12-31T23:00:00.123456-01:00', 0);
  `);
  await signIn(request);
  const early = await request.get('/api/reservations/early-deadline');
  const late = await request.get('/api/reservations/late-deadline');
  expect(early.status()).toBe(200);
  expect(late.status()).toBe(200);
  expect(await early.json()).toMatchObject({ expiresAt: '0000-12-31T23:00:00.123456Z', status: 'expired', items: [] });
  expect(await late.json()).toMatchObject({ expiresAt: '+010000-01-01T00:00:00.123456Z', status: 'active', items: [] });
});

test('RES-03 releases elapsed pooled and serial holds and reuses both stale claim states', async ({
  request, playwright, apiURL, serverClock, database,
}) => {
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await database.query("UPDATE offers SET per_player_limit = 3 WHERE id = 'reserve-offer'");
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    const first = await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [1] }) });
    const second = await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [2] }) });
    const third = await request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
    expect([first.status(), second.status(), third.status()]).toEqual([201, 201, 201]);
    const firstHold = await first.json();
    const secondHold = await second.json();
    await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 1) }), 409, 'PURCHASE_LIMIT_REACHED');

    const deadline = new Date(firstHold.expiresAt);
    serverClock.set(new Date(deadline.getTime() - 1));
    expect(await (await request.get(`/api/reservations/${firstHold.reservationId}`)).json()).toMatchObject({ status: 'active' });
    serverClock.set(deadline);
    await database.query("UPDATE reservations SET status = 'expired' WHERE id = $1", [secondHold.reservationId]);
    expect(await (await request.get(`/api/reservations/${firstHold.reservationId}`)).json()).toMatchObject({ status: 'expired' });
    const free = await request.get('/api/stocks/reserve-numbers/serials');
    expect(await free.json()).toEqual({ stockId: 'reserve-numbers', serials: [
      { serialNumber: 1, state: 'free' }, { serialNumber: 2, state: 'free' }, { serialNumber: 3, state: 'free' },
    ] });
    const cards = await request.get('/api/offers/reserve-offer/stocks');
    expect((await cards.json()).stocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'reserve-pool', available: 5 }),
      expect.objectContaining({ id: 'reserve-numbers', available: 3 }),
    ]));

    const reallocated = await other.post('/api/reservations', { data: { items: [
      pooledItem('reserve-pool', 1), { stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [1, 2] } },
    ] } });
    expect(reallocated.status()).toBe(201);
    const released = await database.query(`
      SELECT reservation_id, released_at IS NOT NULL AS released FROM reservation_item_serials
      WHERE reservation_id = ANY($1::text[]) ORDER BY reservation_id
    `, [[firstHold.reservationId, secondHold.reservationId]]);
    expect(released.rows).toHaveLength(2);
    expect(released.rows.every(row => row.released)).toBe(true);
    expect((await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [3] }) })).status()).toBe(201);
  } finally { await other.dispose(); }
});

test('RES-04 rolls back all items and claim releases when serial insertion fails', async ({ request, database, serverClock }) => {
  await signIn(request);
  const stale = await request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [1] }) });
  expect(stale.status()).toBe(201);
  const { reservationId, expiresAt } = await stale.json();
  serverClock.set(new Date(expiresAt));
  await database.query(`
    CREATE FUNCTION fail_reservation_serial() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.serial_number = 2 THEN RAISE EXCEPTION 'fixture failure on second serial'; END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER fail_reservation_serial BEFORE INSERT ON reservation_item_serials
    FOR EACH ROW EXECUTE FUNCTION fail_reservation_serial();
  `);
  const failed = await request.post('/api/reservations', { data: { items: [
    pooledItem('reserve-pool', 1), { stockId: 'reserve-numbers', selection: { mode: 'serials', serials: [1, 2] } },
  ] } });
  await expectError(failed, 500, 'INTERNAL_ERROR');
  expect((await database.query('SELECT id FROM reservations')).rows).toEqual([{ id: reservationId }]);
  expect((await database.query('SELECT reservation_id, stock_id FROM reservation_items')).rows)
    .toEqual([{ reservation_id: reservationId, stock_id: 'reserve-numbers' }]);
  expect((await database.query('SELECT reservation_id, serial_number, released_at FROM reservation_item_serials')).rows)
    .toEqual([{ reservation_id: reservationId, serial_number: 1, released_at: null }]);
});

test('CAT-04 CAT-05 checks the exact sale window and prioritizes unavailable stock', async ({ request, serverClock, database }) => {
  await database.query(`
    UPDATE offers SET per_player_limit = 1, drop_opens_at = '2026-12-08T10:00:00.000500Z',
      drop_ends_at = '2026-12-08T10:02:00Z' WHERE id = 'reserve-offer';
    UPDATE stocks SET stock_quantity = 1 WHERE id = 'reserve-pool';
  `);
  await signIn(request);
  await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 1) }), 409, 'OFFER_NOT_LIVE');
  serverClock.set(new Date('2026-12-08T10:00:00.001Z'));
  expect((await request.post('/api/reservations', { data: pooled('reserve-pool', 1) })).status()).toBe(201);
  await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 1) }), 409, 'STOCK_UNAVAILABLE');
  serverClock.set(new Date('2026-12-08T10:02:00Z'));
  await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 1) }), 409, 'OFFER_NOT_LIVE');
});

test('INV-04 races any_available against the same final serial', async ({ request, playwright, apiURL, database }) => {
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await database.query("DELETE FROM stock_serials WHERE stock_id = 'reserve-numbers' AND serial_number > 1; UPDATE stocks SET stock_quantity = 1 WHERE id = 'reserve-numbers'");
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    const responses = await Promise.all([
      request.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'any_available' }) }),
      other.post('/api/reservations', { data: numbered('reserve-numbers', { mode: 'serials', serials: [1] }) }),
    ]);
    expect(responses.map(response => response.status()).sort()).toEqual([201, 409]);
    await expectError(responses.find(response => response.status() === 409)!, 409, 'STOCK_UNAVAILABLE');
    const rows = await database.query("SELECT serial_number FROM reservation_item_serials WHERE stock_id = 'reserve-numbers' AND released_at IS NULL");
    expect(rows.rows).toEqual([{ serial_number: 1 }]);
  } finally { await other.dispose(); }
});

test('INV-05 concurrent buyers never reserve more pooled stock than available', async ({ request, playwright, apiURL, database }) => {
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? request : other).post('/api/reservations', { data: pooled('reserve-pool', 1) })));
    expect(results.filter(result => result.status() === 201)).toHaveLength(5);
    expect(results.filter(result => result.status() === 409)).toHaveLength(15);
    for (const result of results.filter(result => result.status() === 409)) await expectError(result, 409, 'STOCK_UNAVAILABLE');
    const committed = await database.query("SELECT count(*)::int AS holds, sum(quantity)::int AS units FROM reservation_items WHERE stock_id = 'reserve-pool'");
    expect(committed.rows).toEqual([{ holds: 5, units: 5 }]);
  } finally { await other.dispose(); }
});

test('GFT-05 parallel gifts and direct holds share the recipient quota', async ({ request, playwright, apiURL, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await database.query("UPDATE offers SET per_player_limit = 2 WHERE id = 'reserve-offer'; UPDATE stocks SET stock_quantity = 25 WHERE id = 'reserve-pool'");
    await signIn(request);
    await signIn(recipient, 'player2@dropvault.test');
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => index % 2
      ? request.post('/api/reservations', { data: { ...pooled('reserve-pool', 1), recipientId: 'demo-player-2' } })
      : recipient.post('/api/reservations', { data: pooled('reserve-pool', 1) })));
    expect(results.filter(result => result.status() === 201)).toHaveLength(2);
    expect(results.filter(result => result.status() === 409)).toHaveLength(18);
    for (const result of results.filter(result => result.status() === 409)) await expectError(result, 409, 'PURCHASE_LIMIT_REACHED');
    const committed = await database.query(`
      SELECT beneficiary_id, count(*)::int AS holds FROM reservations GROUP BY beneficiary_id
    `);
    expect(committed.rows).toEqual([{ beneficiary_id: 'demo-player-2', holds: 2 }]);
    expect((await request.post('/api/reservations', { data: pooled('reserve-pool', 1) })).status()).toBe(201);
  } finally { await recipient.dispose(); }
});

test('LIM-01 counts confirmed and active items across cards per player and offer', async ({ request, playwright, apiURL, database, serverClock }) => {
  const other = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const body = {
      gameId: 'demo-arena', name: 'Quota fixture', category: 'skin', priceMinor: 500,
      dropOpensAt: '2026-12-08T09:00:00Z', dropEndsAt: '2026-12-08T11:00:00Z', perPlayerLimit: 2,
    };
    const firstOffer = await admin.post('/api/offers', { data: body });
    const secondOffer = await admin.post('/api/offers', { data: { ...body, name: 'Other quota', perPlayerLimit: 1 } });
    expect([firstOffer.status(), secondOffer.status()]).toEqual([201, 201]);
    const firstId = (await firstOffer.json()).id;
    const secondId = (await secondOffer.json()).id;
    const firstPool = await admin.post(`/api/offers/${firstId}/stocks`, { data: { stockType: 'pooled', stockQuantity: 5 } });
    const firstNumbers = await admin.post(`/api/offers/${firstId}/stocks`, { data: { stockType: 'numbered', stockQuantity: 3 } });
    const secondPool = await admin.post(`/api/offers/${secondId}/stocks`, { data: { stockType: 'pooled', stockQuantity: 3 } });
    expect([firstPool.status(), firstNumbers.status(), secondPool.status()]).toEqual([201, 201, 201]);
    const poolId = (await firstPool.json()).id;
    const numbersId = (await firstNumbers.json()).id;
    const secondPoolId = (await secondPool.json()).id;
    const purchase = await request.post('/api/reservations', { data: pooled(poolId, 1) });
    expect(purchase.status()).toBe(201);
    const { reservationId, expiresAt } = await purchase.json();
    await database.query("UPDATE reservations SET status = 'confirmed' WHERE id = $1", [reservationId]);
    serverClock.set(new Date(expiresAt));
    expect((await request.post('/api/reservations', { data: numbered(numbersId, { mode: 'serials', serials: [1] }) })).status()).toBe(201);
    await expectError(await request.post('/api/reservations', { data: pooled(poolId, 1) }), 409, 'PURCHASE_LIMIT_REACHED');
    expect((await other.post('/api/reservations', { data: pooled(poolId, 1) })).status()).toBe(201);
    expect((await request.post('/api/reservations', { data: pooled(secondPoolId, 1) })).status()).toBe(201);
    await expectError(await request.post('/api/reservations', { data: pooled(secondPoolId, 1) }), 409, 'PURCHASE_LIMIT_REACHED');
    const committed = await database.query(`
      SELECT reservations.beneficiary_id, stocks.offer_id, count(*)::int AS items
      FROM reservations JOIN reservation_items ON reservation_items.reservation_id = reservations.id
      JOIN stocks ON stocks.id = reservation_items.stock_id
      WHERE stocks.offer_id = ANY($1::text[])
      GROUP BY reservations.beneficiary_id, stocks.offer_id ORDER BY reservations.beneficiary_id, stocks.offer_id
    `, [[firstId, secondId]]);
    expect(committed.rows).toEqual(expect.arrayContaining([
      { beneficiary_id: 'demo-player-1', offer_id: firstId, items: 2 },
      { beneficiary_id: 'demo-player-1', offer_id: secondId, items: 1 },
      { beneficiary_id: 'demo-player-2', offer_id: firstId, items: 1 },
    ]));
    expect(committed.rows).toHaveLength(3);
  } finally { await Promise.all([other.dispose(), admin.dispose()]); }
});

test('RES-01 reads the server clock after the offer lock is acquired', async ({ request, serverClock, database }) => {
  await signIn(request);
  const blocker = await database.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query("SELECT id FROM offers WHERE id = 'reserve-offer' FOR UPDATE");
    const waiting = request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
    await expect.poll(async () => {
      const { rows } = await database.query(`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'
      `);
      return rows[0].waiting;
    }).toBeGreaterThan(0);
    serverClock.set(new Date('2026-12-08T10:01:00Z'));
    await blocker.query('COMMIT');
    const created = await waiting;
    expect(created.status()).toBe(201);
    expect((await created.json()).expiresAt).toBe('2026-12-08T10:08:00.000Z');

    await blocker.query('BEGIN');
    await blocker.query("SELECT id FROM offers WHERE id = 'reserve-offer' FOR UPDATE");
    const closing = request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
    await expect.poll(async () => {
      const { rows } = await database.query(`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'
      `);
      return rows[0].waiting;
    }).toBeGreaterThan(0);
    serverClock.set(new Date('2026-12-08T11:00:00Z'));
    await blocker.query('COMMIT');
    await expectError(await closing, 409, 'OFFER_NOT_LIVE');
    expect((await database.query('SELECT id FROM reservations')).rowCount).toBe(1);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('RES-06 preserves safe minor-unit totals and rejects overflow without a hold', async ({ request, database }) => {
  await database.query("UPDATE offers SET price_minor = 9007199254740991 WHERE id = 'reserve-offer'");
  await signIn(request);
  const created = await request.post('/api/reservations', { data: pooled('reserve-pool', 1) });
  expect(created.status()).toBe(201);
  const { reservationId } = await created.json();
  expect((await (await request.get(`/api/reservations/${reservationId}`)).json()).totalMinor).toBe(Number.MAX_SAFE_INTEGER);
  await expectError(await request.post('/api/reservations', { data: pooled('reserve-pool', 2) }), 400, 'VALIDATION_ERROR');
  expect((await database.query('SELECT id FROM reservations')).rowCount).toBe(1);
});

function pooledItem(stockId: string, quantity: number) {
  return { stockId, selection: { mode: 'pooled', quantity } };
}
function pooled(stockId: string, quantity: number) { return { items: [pooledItem(stockId, quantity)] }; }
function numbered(stockId: string, selection: { mode: 'any_available' } | { mode: 'serials'; serials: number[] }) {
  return { items: [{ stockId, selection }] };
}

async function expectError(response: APIResponse, status: number, code: string) {
  expect(response.status()).toBe(status);
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
}

async function signIn(request: APIRequestContext, email = 'player1@dropvault.test') {
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}
