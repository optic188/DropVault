import type { APIRequestContext } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('INV-08 sends the stock snapshot first over the player stream', async ({ request, apiURL }) => {
  await signIn(request);
  const cookie = await sessionCookie(request);
  const controller = new AbortController();
  try {
    const response = await fetch(`${apiURL}/api/offers/demo-offer-001/stock-events`, {
      headers: { cookie }, signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const stream = new EventStream(response.body!.getReader(), controller);
    const event = await stream.next();
    expect(event).toEqual({ event: 'stock.snapshot', data: {
      offerId: 'demo-offer-001', stocks: [
        { stockId: 'demo-offer-001-numbered', available: 10 },
        { stockId: 'demo-offer-001-pooled', available: 50 },
      ],
    } });
    await stream.close();
  } finally {
    controller.abort();
  }
});

test('INV-08 snapshots an existing offer with no stock cards', async ({ database, request, apiURL }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('stream-empty', 'demo-arena', 'Empty', 'skin', 100, 1, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z')
  `);
  await signIn(request);
  const stream = await openStream(apiURL, await sessionCookie(request), 'stream-empty');
  try {
    expect(await stream.next()).toEqual({ event: 'stock.snapshot', data: { offerId: 'stream-empty', stocks: [] } });
  } finally {
    await stream.close();
  }
});

test('INV-08 INV-09 sends committed updates only to the selected offer subscribers', async ({ database, request, playwright, apiURL }) => {
  await database.query(`
    INSERT INTO users (id, email, password_hash, role)
    SELECT 'stream-third', 'third@dropvault.test', password_hash, 'player' FROM users WHERE id = 'demo-player-1';
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('stream:A', 'demo-arena', 'Stream A', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
           ('stream', 'demo-arena', 'Stream B', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('pool:1', 'stream:A', 'pooled', 3), ('numbered/1', 'stream:A', 'numbered', 2),
           ('A:pool:1', 'stream', 'pooled', 4);
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('numbered/1', 1), ('numbered/1', 2);
  `);
  const second = await playwright.request.newContext({ baseURL: apiURL });
  const third = await playwright.request.newContext({ baseURL: apiURL });
  const streams: EventStream[] = [];
  try {
    await signIn(request);
    await signIn(second, 'player2@dropvault.test');
    await signIn(third, 'third@dropvault.test');
    const first = await openStream(apiURL, await sessionCookie(request), 'stream:A');
    const another = await openStream(apiURL, await sessionCookie(second), 'stream:A');
    const control = await openStream(apiURL, await sessionCookie(third), 'stream');
    streams.push(first, another, control);
    const snapshot = { event: 'stock.snapshot', data: { offerId: 'stream:A', stocks: [
      { stockId: 'numbered/1', available: 2 }, { stockId: 'pool:1', available: 3 },
    ] } };
    expect(await first.next()).toEqual(snapshot);
    expect(await another.next()).toEqual(snapshot);
    expect(await control.next()).toEqual({ event: 'stock.snapshot', data: {
      offerId: 'stream', stocks: [{ stockId: 'A:pool:1', available: 4 }],
    } });

    const reserved = await request.post('/api/reservations', { data: { items: [
      { stockId: 'pool:1', selection: { mode: 'pooled', quantity: 2 } },
    ] } });
    expect(reserved.status()).toBe(201);
    const pooledUpdate = { event: 'stock.updated', data: { offerId: 'stream:A', stockId: 'pool:1', available: 1 } };
    expect(await first.next()).toEqual(pooledUpdate);
    expect(await another.next()).toEqual(pooledUpdate);
    await expect(control.next(150)).rejects.toThrow('Timed out waiting for an event');

    const rejected = await request.post('/api/reservations', { data: { items: [
      { stockId: 'pool:1', selection: { mode: 'pooled', quantity: 2 } },
    ] } });
    expect(rejected.status()).toBe(409);
    await expect(first.next(150)).rejects.toThrow('Timed out waiting for an event');
    await expect(another.next(150)).rejects.toThrow('Timed out waiting for an event');

    const numbered = await second.post('/api/reservations', { data: { items: [
      { stockId: 'numbered/1', selection: { mode: 'serials', serials: [1] } },
    ] } });
    expect(numbered.status()).toBe(201);
    const numberedUpdate = { event: 'stock.updated', data: { offerId: 'stream:A', stockId: 'numbered/1', available: 1 } };
    expect(await first.next()).toEqual(numberedUpdate);
    expect(await another.next()).toEqual(numberedUpdate);
    await expect(control.next(150)).rejects.toThrow('Timed out waiting for an event');

    await database.query(`
      CREATE FUNCTION fail_stream_serial() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture failure'; END; $$;
      CREATE TRIGGER fail_stream_serial BEFORE INSERT ON reservation_item_serials
      FOR EACH ROW EXECUTE FUNCTION fail_stream_serial();
    `);
    const failed = await second.post('/api/reservations', { data: { items: [
      { stockId: 'pool:1', selection: { mode: 'pooled', quantity: 1 } },
      { stockId: 'numbered/1', selection: { mode: 'serials', serials: [2] } },
    ] } });
    expect(failed.status()).toBe(500);
    await expect(first.next(150)).rejects.toThrow('Timed out waiting for an event');
    await expect(another.next(150)).rejects.toThrow('Timed out waiting for an event');
    expect((await database.query('SELECT id FROM reservations')).rowCount).toBe(2);

    await another.close();
    const reconnected = await openStream(apiURL, await sessionCookie(second), 'stream:A');
    streams.push(reconnected);
    expect(await reconnected.next()).toEqual({ event: 'stock.snapshot', data: { offerId: 'stream:A', stocks: [
      { stockId: 'numbered/1', available: 1 }, { stockId: 'pool:1', available: 1 },
    ] } });
  } finally {
    await Promise.all(streams.map(stream => stream.close()));
    await Promise.all([second.dispose(), third.dispose()]);
  }
});

test('INV-08 retries a failed post-commit publication without changing the successful reservation response', async ({ database, request, apiURL }) => {
  await makeDemoOfferLive(database);
  await signIn(request);
  const stream = await openStream(apiURL, await sessionCookie(request), 'demo-offer-001');
  const injection = failNextStockRead(database, 'demo-offer-001');
  try {
    expect((await stream.next()).event).toBe('stock.snapshot');
    injection.enable();
    const result = await request.post('/api/reservations', { data: { items: [
      { stockId: 'demo-offer-001-pooled', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(result.status()).toBe(201);
    const { reservationId } = await result.json();
    expect(await stream.next()).toEqual({ event: 'stock.updated', data: {
      offerId: 'demo-offer-001', stockId: 'demo-offer-001-pooled', available: 49,
    } });
    expect(injection.failures()).toBe(1);
    expect((await database.query('SELECT id FROM reservations WHERE id = $1', [reservationId])).rowCount).toBe(1);
  } finally {
    injection.restore();
    await stream.close();
  }
});

test('INV-08 delivers a concurrent commit after the snapshot already read from PostgreSQL', async ({ database, request, apiURL }) => {
  await makeDemoOfferLive(database);
  await signIn(request);
  const pause = pauseNextStockRead(database, 'demo-offer-001');
  let stream: EventStream | undefined;
  try {
    const opening = openStream(apiURL, await sessionCookie(request), 'demo-offer-001');
    await pause.started;
    const result = await request.post('/api/reservations', { data: { items: [
      { stockId: 'demo-offer-001-pooled', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(result.status()).toBe(201);
    pause.resume();
    stream = await opening;
    expect(await stream.next()).toEqual({ event: 'stock.snapshot', data: { offerId: 'demo-offer-001', stocks: [
      { stockId: 'demo-offer-001-numbered', available: 10 }, { stockId: 'demo-offer-001-pooled', available: 50 },
    ] } });
    expect(await stream.next()).toEqual({ event: 'stock.updated', data: {
      offerId: 'demo-offer-001', stockId: 'demo-offer-001-pooled', available: 49,
    } });
  } finally {
    pause.resume();
    pause.restore();
    await stream?.close();
  }
});

test('INV-08 removes the subscriber after the client disconnects', async ({ database, request, apiURL }) => {
  await makeDemoOfferLive(database);
  await signIn(request);
  const stream = await openStream(apiURL, await sessionCookie(request), 'demo-offer-001');
  expect((await stream.next()).event).toBe('stock.snapshot');
  await stream.close();
  await delay(100);
  const spy = countStockReads(database, 'demo-offer-001');
  try {
    const result = await request.post('/api/reservations', { data: { items: [
      { stockId: 'demo-offer-001-pooled', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(result.status()).toBe(201);
    await delay(150);
    expect(spy.count()).toBe(0);
  } finally {
    spy.restore();
  }
});

test.describe('automatic expiry', () => {
test.use({ expiryIntervalMs: 40 });
test('INV-08 INV-09 expires mixed holds without an HTTP request and preserves confirmed sales', async ({
  database, request, playwright, apiURL, serverClock,
}) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('expiry:A', 'demo-arena', 'Expiry A', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
           ('expiry:B', 'demo-circuit', 'Expiry B', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('expiry:pool', 'expiry:A', 'pooled', 4), ('expiry:numbers', 'expiry:A', 'numbered', 3),
           ('expiry:other', 'expiry:B', 'pooled', 2);
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'expiry:numbers', generate_series(1, 3);
    INSERT INTO reservations (id, buyer_id, status, created_at, expires_at, total_minor)
    VALUES ('expiry:confirmed', 'demo-player-1', 'confirmed', '2026-12-08T09:00:00Z', '2026-12-08T09:07:00Z', 200);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('expiry:confirmed', 'expiry:pool', 'pooled', 1, 100), ('expiry:confirmed', 'expiry:numbers', 'numbered', NULL, 100);
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ('expiry:confirmed', 'expiry:numbers', 3);
  `);
  const second = await playwright.request.newContext({ baseURL: apiURL });
  const third = await playwright.request.newContext({ baseURL: apiURL });
  const streams: EventStream[] = [];
  try {
    await signIn(request);
    await signIn(second, 'player2@dropvault.test');
    await signIn(third);
    const first = await openStream(apiURL, await sessionCookie(request), 'expiry:A');
    const another = await openStream(apiURL, await sessionCookie(second), 'expiry:A');
    const control = await openStream(apiURL, await sessionCookie(third), 'expiry:B');
    streams.push(first, another, control);
    const initial = { event: 'stock.snapshot', data: { offerId: 'expiry:A', stocks: [
      { stockId: 'expiry:numbers', available: 2 }, { stockId: 'expiry:pool', available: 3 },
    ] } };
    expect(await first.next()).toEqual(initial);
    expect(await another.next()).toEqual(initial);
    expect((await control.next()).event).toBe('stock.snapshot');

    const reserved = await second.post('/api/reservations', { data: { items: [
      { stockId: 'expiry:pool', selection: { mode: 'pooled', quantity: 2 } },
      { stockId: 'expiry:numbers', selection: { mode: 'serials', serials: [1] } },
    ] } });
    expect(reserved.status()).toBe(201);
    const { reservationId, expiresAt } = await reserved.json();
    const reduced = [
      { event: 'stock.updated', data: { offerId: 'expiry:A', stockId: 'expiry:numbers', available: 1 } },
      { event: 'stock.updated', data: { offerId: 'expiry:A', stockId: 'expiry:pool', available: 1 } },
    ];
    for (const stream of [first, another]) for (const event of reduced) expect(await stream.next()).toEqual(event);

    serverClock.set(new Date(expiresAt));
    const restored = [
      { event: 'stock.updated', data: { offerId: 'expiry:A', stockId: 'expiry:numbers', available: 2 } },
      { event: 'stock.updated', data: { offerId: 'expiry:A', stockId: 'expiry:pool', available: 3 } },
    ];
    for (const stream of [first, another]) for (const event of restored) expect(await stream.next()).toEqual(event);
    await expect(control.next(150)).rejects.toThrow('Timed out waiting for an event');
    await expect(first.next(150)).rejects.toThrow('Timed out waiting for an event');
    const holds = await database.query(`
      SELECT id, status, expires_at FROM reservations WHERE id = ANY($1::text[]) ORDER BY id
    `, [[reservationId, 'expiry:confirmed']]);
    expect(holds.rows.find(row => row.id === reservationId)).toMatchObject({ status: 'expired', expires_at: new Date(expiresAt) });
    expect(holds.rows.find(row => row.id === 'expiry:confirmed')).toMatchObject({ status: 'confirmed' });
    const claims = await database.query(`
      SELECT reservation_id, released_at IS NOT NULL AS released FROM reservation_item_serials
      WHERE reservation_id = ANY($1::text[])
    `, [[reservationId, 'expiry:confirmed']]);
    expect(claims.rows).toEqual(expect.arrayContaining([
      { reservation_id: reservationId, released: true }, { reservation_id: 'expiry:confirmed', released: false },
    ]));
  } finally {
    await Promise.all(streams.map(stream => stream.close()));
    await Promise.all([second.dispose(), third.dispose()]);
  }
});

test('INV-09 retries a failed expiry publication and continues processing another offer', async ({ database, request, apiURL, serverClock }) => {
  await seedExpiryPair(database);
  await signIn(request);
  const first = await openStream(apiURL, await sessionCookie(request), 'retry-expiry-a');
  const second = await openStream(apiURL, await sessionCookie(request), 'retry-expiry-b');
  const injection = failNextStockRead(database, 'retry-expiry-a');
  try {
    expect((await first.next()).event).toBe('stock.snapshot');
    expect((await second.next()).event).toBe('stock.snapshot');
    injection.enable();
    serverClock.set(new Date('2026-12-08T10:01:00Z'));
    expect(await second.next()).toEqual({ event: 'stock.updated', data: {
      offerId: 'retry-expiry-b', stockId: 'retry-stock-b', available: 1,
    } });
    expect(await first.next()).toEqual({ event: 'stock.updated', data: {
      offerId: 'retry-expiry-a', stockId: 'retry-stock-a', available: 1,
    } });
    expect(injection.failures()).toBe(1);
    const result = await database.query("SELECT id, status FROM reservations WHERE id LIKE 'retry-hold-%' ORDER BY id");
    expect(result.rows).toEqual([{ id: 'retry-hold-a', status: 'expired' }, { id: 'retry-hold-b', status: 'expired' }]);
  } finally {
    injection.restore();
    await Promise.all([first.close(), second.close()]);
  }
});

test('INV-09 a delayed publication does not stop expiry of another offer', async ({ database, request, apiURL, serverClock }) => {
  await seedExpiryPair(database);
  await signIn(request);
  const first = await openStream(apiURL, await sessionCookie(request), 'retry-expiry-a');
  const second = await openStream(apiURL, await sessionCookie(request), 'retry-expiry-b');
  try {
    expect((await first.next()).event).toBe('stock.snapshot');
    expect((await second.next()).event).toBe('stock.snapshot');
    const pause = pauseNextStockRead(database, 'retry-expiry-a');
    try {
      serverClock.set(new Date('2026-12-08T10:01:00Z'));
      await pause.started;
      expect(await second.next()).toEqual({ event: 'stock.updated', data: {
        offerId: 'retry-expiry-b', stockId: 'retry-stock-b', available: 1,
      } });
      pause.resume();
      expect(await first.next()).toEqual({ event: 'stock.updated', data: {
        offerId: 'retry-expiry-a', stockId: 'retry-stock-a', available: 1,
      } });
    } finally {
      pause.resume();
      pause.restore();
    }
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test('INV-08 expiry racing a new reservation preserves the new serial hold and final event', async ({ database, request, playwright, apiURL, serverClock }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('expiry-race', 'demo-arena', 'Expiry race', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES ('race-numbered', 'expiry-race', 'numbered', 1);
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('race-numbered', 1);
  `);
  const other = await playwright.request.newContext({ baseURL: apiURL });
  let stream: EventStream | undefined;
  const blocker = await database.connect();
  try {
    await signIn(request);
    await signIn(other, 'player2@dropvault.test');
    stream = await openStream(apiURL, await sessionCookie(request), 'expiry-race');
    expect((await stream.next()).event).toBe('stock.snapshot');
    const hold = await request.post('/api/reservations', { data: { items: [
      { stockId: 'race-numbered', selection: { mode: 'serials', serials: [1] } },
    ] } });
    expect(hold.status()).toBe(201);
    const first = await hold.json();
    expect((await stream.next()).data).toEqual({ offerId: 'expiry-race', stockId: 'race-numbered', available: 0 });
    await blocker.query('BEGIN');
    await blocker.query("SELECT id FROM offers WHERE id = 'expiry-race' FOR UPDATE");
    serverClock.set(new Date(first.expiresAt));
    const waiting = other.post('/api/reservations', { data: { items: [
      { stockId: 'race-numbered', selection: { mode: 'serials', serials: [1] } },
    ] } });
    await expect.poll(async () => {
      const { rows } = await database.query(`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'
      `);
      return rows[0].waiting;
    }).toBeGreaterThanOrEqual(2);
    await blocker.query('COMMIT');
    const replacement = await waiting;
    expect(replacement.status()).toBe(201);
    const replacementId = (await replacement.json()).reservationId;
    await stream.next();
    expect((await stream.next()).data).toEqual({ offerId: 'expiry-race', stockId: 'race-numbered', available: 0 });
    const state = await database.query(`
      SELECT id, status FROM reservations WHERE id = ANY($1::text[]) ORDER BY id
    `, [[first.reservationId, replacementId]]);
    expect(state.rows).toEqual(expect.arrayContaining([
      { id: first.reservationId, status: 'expired' }, { id: replacementId, status: 'active' },
    ]));
    const claims = await database.query(`
      SELECT reservation_id, released_at IS NULL AS occupied FROM reservation_item_serials
      WHERE reservation_id = ANY($1::text[])
    `, [[first.reservationId, replacementId]]);
    expect(claims.rows).toEqual(expect.arrayContaining([
      { reservation_id: first.reservationId, occupied: false }, { reservation_id: replacementId, occupied: true },
    ]));
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await stream?.close();
    await other.dispose();
  }
});

test('INV-08 expires old reservations across multiple offers and reservations without items', async ({ database, request, apiURL, serverClock }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('legacy:A', 'demo-arena', 'Legacy A', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
           ('legacy:B', 'demo-arena', 'Legacy B', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('legacy:pool', 'legacy:A', 'pooled', 2), ('legacy:numbers', 'legacy:B', 'numbered', 2);
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('legacy:numbers', 1), ('legacy:numbers', 2);
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('legacy-mixed', 'demo-player-1', '2026-12-08T09:59:00Z', '2026-12-08T10:01:00Z', 200),
           ('legacy-empty', 'demo-player-1', '2026-12-08T09:59:00Z', '2026-12-08T10:01:00Z', 0);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('legacy-mixed', 'legacy:pool', 'pooled', 1, 100), ('legacy-mixed', 'legacy:numbers', 'numbered', NULL, 100);
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES ('legacy-mixed', 'legacy:numbers', 1);
  `);
  await signIn(request);
  const first = await openStream(apiURL, await sessionCookie(request), 'legacy:A');
  const second = await openStream(apiURL, await sessionCookie(request), 'legacy:B');
  try {
    expect((await first.next()).data).toEqual({ offerId: 'legacy:A', stocks: [{ stockId: 'legacy:pool', available: 1 }] });
    expect((await second.next()).data).toEqual({ offerId: 'legacy:B', stocks: [{ stockId: 'legacy:numbers', available: 1 }] });
    serverClock.set(new Date('2026-12-08T10:01:00Z'));
    expect((await first.next()).data).toEqual({ offerId: 'legacy:A', stockId: 'legacy:pool', available: 2 });
    expect((await second.next()).data).toEqual({ offerId: 'legacy:B', stockId: 'legacy:numbers', available: 2 });
    const holds = await database.query("SELECT id, status FROM reservations WHERE id LIKE 'legacy-%' ORDER BY id");
    expect(holds.rows).toEqual([{ id: 'legacy-empty', status: 'expired' }, { id: 'legacy-mixed', status: 'expired' }]);
    expect((await database.query("SELECT released_at IS NOT NULL AS released FROM reservation_item_serials WHERE reservation_id = 'legacy-mixed'")).rows)
      .toEqual([{ released: true }]);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test('INV-08 keeps existing offer and stock IDs opaque through snapshot and expiry', async ({ database, request, apiURL, serverClock }) => {
  const offerId = ' ';
  const stockId = '\t';
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ($1, 'demo-arena', 'Opaque ID', 'skin', 100, 1, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z')
  `, [offerId]);
  await database.query("INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES ($1, $2, 'pooled', 1)", [stockId, offerId]);
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('opaque-hold', 'demo-player-1', '2026-12-08T09:59:00Z', '2026-12-08T10:01:00Z', 100)
  `);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('opaque-hold', $1, 'pooled', 1, 100)
  `, [stockId]);
  await signIn(request);
  const stream = await openStream(apiURL, await sessionCookie(request), offerId);
  try {
    expect(await stream.next()).toEqual({ event: 'stock.snapshot', data: {
      offerId, stocks: [{ stockId, available: 0 }],
    } });
    serverClock.set(new Date('2026-12-08T10:01:00Z'));
    expect(await stream.next()).toEqual({ event: 'stock.updated', data: { offerId, stockId, available: 1 } });
  } finally {
    await stream.close();
  }
});
});

test('CAT-06 RES-07 rejects admission before opening a stream', async ({ request, playwright, apiURL, serverClock }) => {
  const player = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(player);
    await signIn(admin, 'admin@dropvault.test');
    const path = '/api/offers/demo-offer-001/stock-events';
    for (const [actor, code, error] of [
      [request, 401, 'UNAUTHENTICATED'], [admin, 403, 'FORBIDDEN'],
    ] as const) {
      const response = await actor.get(path);
      expect(response.status()).toBe(code);
      expect(response.headers()['content-type']).toContain('application/json');
      expect(await response.json()).toMatchObject({ error: { code: error } });
    }
    const missing = await player.get('/api/offers/no-such-offer/stock-events');
    expect(missing.status()).toBe(404);
    expect(missing.headers()['content-type']).toContain('application/json');
    expect(await missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    const invalid = await player.get('/api/offers/%00/stock-events');
    expect(invalid.status()).toBe(400);
    expect(invalid.headers()['content-type']).toContain('application/json');
    expect(await invalid.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

    const cookie = await sessionCookie(player);
    serverClock.set(new Date(serverClock.now().getTime() + 8 * 60 * 60_000));
    const expired = await request.get(path, { headers: { cookie } });
    expect(expired.status()).toBe(401);
    expect(expired.headers()['content-type']).toContain('application/json');
    expect(await expired.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  } finally {
    await Promise.all([player.dispose(), admin.dispose()]);
  }
});

test('INV-08 shutdown closes an open stream and stops the running API process', async ({ database }) => {
  const { rows } = await database.query<{ name: string }>('SELECT current_database() AS name');
  const options = database.options;
  const url = options.connectionString ? new URL(options.connectionString) : new URL('postgresql://localhost/postgres');
  if (!options.connectionString) {
    url.username = String(options.user);
    url.password = String(options.password);
    url.port = String(options.port);
    if (options.host) url.searchParams.set('host', options.host);
  }
  url.pathname = `/${rows[0].name}`;

  const portReservation = createServer();
  portReservation.listen(0, '127.0.0.1');
  await once(portReservation, 'listening');
  const address = portReservation.address();
  if (!address || typeof address === 'string') throw new Error('Could not reserve a local port.');
  const port = address.port;
  await new Promise<void>(resolve => portReservation.close(() => resolve()));
  const child = spawn(process.execPath, ['api/src/server.ts'], {
    env: { ...process.env, DATABASE_URL: url.href, DROPVAULT_SEED_DEMO: '0',
      SESSION_SECRET: 'test-secret-with-more-than-thirty-two-characters', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk.toString(); });
  let stream: EventStream | undefined;
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1_000) });
        ready = response.status === 200;
        await response.body?.cancel();
        if (ready) break;
      } catch (error) {
        if (!(error instanceof TypeError || (error as Error).name === 'TimeoutError')) throw error;
      }
      await delay(50);
    }
    expect(ready, output).toBe(true);
    const login = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'player1@dropvault.test', password: 'DropVault-Demo!' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    await login.body?.cancel();
    stream = await openStream(base, cookie, 'demo-offer-001');
    expect((await stream.next()).event).toBe('stock.snapshot');
    child.kill('SIGTERM');
    const result = await Promise.race([exited, delay(3_000).then(() => { throw new Error(`API did not stop after SIGTERM: ${output}`); })]);
    expect(result[0]).toBe(0);
    await expect(stream.next()).rejects.toThrow('The event stream ended');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await stream?.close();
  }
});

async function signIn(request: APIRequestContext, email = 'player1@dropvault.test') {
  expect((await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } })).status()).toBe(200);
}

async function sessionCookie(request: APIRequestContext) {
  const cookie = (await request.storageState()).cookies[0];
  return `${cookie.name}=${cookie.value}`;
}

type QueryOverride = { query: (...args: unknown[]) => unknown };

async function makeDemoOfferLive(database: Pool) {
  await database.query(`
    UPDATE offers SET drop_opens_at = '2026-12-08T09:00:00Z', drop_ends_at = '2026-12-08T11:00:00Z'
    WHERE id = 'demo-offer-001'
  `);
}

async function seedExpiryPair(database: Pool) {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('retry-expiry-a', 'demo-arena', 'Retry A', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
           ('retry-expiry-b', 'demo-arena', 'Retry B', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('retry-stock-a', 'retry-expiry-a', 'pooled', 1), ('retry-stock-b', 'retry-expiry-b', 'pooled', 1);
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('retry-hold-a', 'demo-player-1', '2026-12-08T09:59:00Z', '2026-12-08T10:01:00Z', 100),
           ('retry-hold-b', 'demo-player-1', '2026-12-08T09:59:00Z', '2026-12-08T10:01:00Z', 100);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('retry-hold-a', 'retry-stock-a', 'pooled', 1, 100), ('retry-hold-b', 'retry-stock-b', 'pooled', 1, 100);
  `);
}

function isStockRead(args: unknown[], offerId: string) {
  return typeof args[0] === 'string' && args[0].includes('WITH stock_availability')
    && Array.isArray(args[1]) && args[1][1] === offerId;
}

function failNextStockRead(database: Pool, offerId: string) {
  const target = database as unknown as QueryOverride;
  const original = target.query;
  let enabled = false;
  let count = 0;
  target.query = (...args) => {
    if (enabled && count === 0 && isStockRead(args, offerId)) {
      count++;
      return Promise.reject(new Error('Injected stock read failure'));
    }
    return Reflect.apply(original, database, args);
  };
  return { enable: () => { enabled = true; }, failures: () => count, restore: () => { target.query = original; } };
}

function countStockReads(database: Pool, offerId: string) {
  const target = database as unknown as QueryOverride;
  const original = target.query;
  let count = 0;
  target.query = (...args) => {
    if (isStockRead(args, offerId)) count++;
    return Reflect.apply(original, database, args);
  };
  return { count: () => count, restore: () => { target.query = original; } };
}

function pauseNextStockRead(database: Pool, offerId: string) {
  const target = database as unknown as QueryOverride;
  const original = target.query;
  let started!: () => void;
  let resume!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  let used = false;
  target.query = (...args) => {
    const result = Reflect.apply(original, database, args);
    if (!used && isStockRead(args, offerId)) {
      used = true;
      return Promise.resolve(result).then(async value => {
        started();
        await resumed;
        return value;
      });
    }
    return result;
  };
  return { started: startedPromise, resume, restore: () => { target.query = original; } };
}

async function openStream(apiURL: string, cookie: string, offerId: string) {
  const controller = new AbortController();
  const response = await fetch(`${apiURL}/api/offers/${encodeURIComponent(offerId)}/stock-events`, {
    headers: { cookie }, signal: controller.signal,
  });
  expect(response.status).toBe(200);
  return new EventStream(response.body!.getReader(), controller);
}

class EventStream {
  private buffer = '';
  private readonly decoder = new TextDecoder();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly controller: AbortController;
  private reading?: Promise<void>;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, controller: AbortController) {
    this.reader = reader;
    this.controller = controller;
  }

  async next(timeout = 2_000): Promise<{ event: string; data: unknown }> {
    const deadline = Date.now() + timeout;
    while (!this.buffer.includes('\n\n')) {
      if (!this.reading) {
        this.reading = this.reader.read().then(result => {
          if (result.done) throw new Error('The event stream ended before an event.');
          this.buffer += this.decoder.decode(result.value, { stream: true }).replace(/\r\n/g, '\n');
        }).finally(() => { this.reading = undefined; });
        void this.reading.catch(() => {});
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.reading, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for an event')), Math.max(0, deadline - Date.now()));
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    const end = this.buffer.indexOf('\n\n');
    const lines = this.buffer.slice(0, end).split('\n');
    this.buffer = this.buffer.slice(end + 2);
    const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
    const data = lines.find(line => line.startsWith('data:'))?.slice(5).trim();
    if (!event || !data) throw new Error('The event stream returned an incomplete event.');
    return { event, data: JSON.parse(data) };
  }

  async close() {
    this.controller.abort();
    await this.reader.cancel().catch(() => {});
  }
}
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
