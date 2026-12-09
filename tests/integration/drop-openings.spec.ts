import type { APIRequestContext } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { confirmReservationPayment, expect, test } from '../fixtures.ts';

type Offer = { id: string; state: string; remainingStock: number; dropOpensAt: string; dropEndsAt: string };
type SeedOffer = { id: string; name: string; opening: string; ending: string; millisecondAligned: boolean };

async function signIn(request: APIRequestContext) {
  expect((await request.post('/api/session', { data: {
    email: 'player1@dropvault.test', password: 'DropVault-Demo!',
  } })).status()).toBe(200);
}

async function catalog(request: APIRequestContext) {
  const response = await request.get('/api/offers');
  expect(response.status()).toBe(200);
  return (await response.json() as { offers: Offer[] }).offers;
}

async function reserve(request: APIRequestContext, stockId: string) {
  return request.post('/api/reservations', { data: { items: [
    { stockId, selection: { mode: 'pooled', quantity: 1 } },
  ] } });
}

test('CAT-04 RUN-03 opens both fresh demo drops at their exact persisted boundaries', async ({ database, request, serverClock }) => {
  const clockMilliseconds = async () => Number((await database.query<{ milliseconds: string }>(`
    SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS milliseconds
  `)).rows[0].milliseconds);
  const beforeSeed = await clockMilliseconds();
  await applyMigrations(database, { seedDemo: true });
  const afterSeed = await clockMilliseconds();
  const { rows } = await database.query<SeedOffer>(`
    SELECT id, name,
      to_char(drop_opens_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS opening,
      to_char(drop_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ending,
      date_trunc('milliseconds', drop_opens_at) = drop_opens_at AS "millisecondAligned"
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `);
  expect(rows.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: 'demo-offer-001', name: 'Ember Keep Starter Credits' },
    { id: 'demo-offer-002', name: 'Ember Keep Scout Skin' },
  ]);
  // The HTTP clock uses Date, so its exact boundary must be representable in milliseconds.
  expect(rows.map(row => row.millisecondAligned)).toEqual([true, true]);
  const openings = rows.map(row => new Date(row.opening));
  const seedTime = openings[0].getTime() - 60_000;
  expect(seedTime).toBeGreaterThanOrEqual(beforeSeed);
  expect(seedTime).toBeLessThanOrEqual(afterSeed);
  expect(openings[1].getTime() - seedTime).toBe(180_000);

  serverClock.set(new Date(seedTime));
  await signIn(request);
  const initial = await catalog(request);
  for (const row of rows) {
    expect(initial.find(offer => offer.id === row.id)).toMatchObject({
      state: 'upcoming', remainingStock: 60, dropOpensAt: row.opening, dropEndsAt: row.ending,
    });
  }
  for (const [index, row] of rows.entries()) {
    serverClock.set(new Date(openings[index].getTime() - 1));
    expect((await catalog(request)).find(offer => offer.id === row.id)).toMatchObject({ state: 'upcoming', dropOpensAt: row.opening });
    const early = await reserve(request, `${row.id}-pooled`);
    expect(early.status()).toBe(409);
    expect(await early.json()).toMatchObject({ error: { code: 'OFFER_NOT_LIVE' } });
    serverClock.set(openings[index]);
    expect((await catalog(request)).find(offer => offer.id === row.id)).toMatchObject({ state: 'live', dropOpensAt: row.opening });
    expect((await reserve(request, `${row.id}-pooled`)).status()).toBe(201);
  }
});

test('RUN-03 starts the demo timeline after waiting for the migration lock', async ({ database }) => {
  const locker = await database.connect();
  let seeding: Promise<void> | undefined;
  let released = false;
  try {
    await locker.query('BEGIN');
    await locker.query("SELECT pg_advisory_xact_lock(hashtext('dropvault:schema'))");
    seeding = applyMigrations(database, { seedDemo: true });
    void seeding.catch(() => undefined);
    await expect.poll(async () => (await database.query(`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query LIKE '%pg_advisory_xact_lock%'
    `)).rows[0].waiting).toBeGreaterThan(0);
    await delay(1_100);
    const releaseTime = (await database.query<{ milliseconds: string }>(`
      SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS milliseconds
    `)).rows[0].milliseconds;
    await locker.query('COMMIT');
    released = true;
    await seeding;
    const seeded = await database.query<{ milliseconds: string }>(`
      SELECT floor(extract(epoch FROM (drop_opens_at - interval '1 minute')) * 1000)::bigint::text AS milliseconds
      FROM offers WHERE id = 'demo-offer-001'
    `);
    expect(Number(seeded.rows[0].milliseconds)).toBeGreaterThanOrEqual(Number(releaseTime));
  } finally {
    if (!released) await locker.query('ROLLBACK');
    locker.release();
    await seeding?.catch(() => undefined);
  }
});

test('CAT-05 @payments sells the last unit and ends another drop with remaining stock', async ({
  database, request, providerURL, serverClock,
}) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ id: string; opensAt: Date; endsAt: Date }>(`
    SELECT id, drop_opens_at AS "opensAt", drop_ends_at AS "endsAt"
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `);
  // Isolate a last-unit sale while leaving the second seeded offer untouched.
  await database.query(`
    DELETE FROM stock_serials WHERE stock_id = 'demo-offer-001-numbered';
    DELETE FROM stocks WHERE id = 'demo-offer-001-numbered';
    UPDATE stocks SET stock_quantity = 1 WHERE id = 'demo-offer-001-pooled'
  `);
  serverClock.set(rows[0].opensAt);
  await signIn(request);
  expect((await catalog(request)).find(offer => offer.id === rows[0].id)).toMatchObject({ state: 'live', remainingStock: 1 });
  const hold = await reserve(request, 'demo-offer-001-pooled');
  expect(hold.status()).toBe(201);
  const { reservationId } = await hold.json();
  const { orderId } = await confirmReservationPayment(request, providerURL, reservationId);
  expect((await database.query('SELECT id FROM orders WHERE id = $1 AND reservation_id = $2', [orderId, reservationId])).rowCount).toBe(1);
  expect((await catalog(request)).find(offer => offer.id === rows[0].id)).toMatchObject({ state: 'sold out', remainingStock: 0 });
  const soldOut = await reserve(request, 'demo-offer-001-pooled');
  expect(soldOut.status()).toBe(409);
  expect(await soldOut.json()).toMatchObject({ error: { code: 'STOCK_UNAVAILABLE' } });

  serverClock.set(new Date(rows[1].endsAt.getTime() - 1));
  await signIn(request);
  expect((await catalog(request)).find(offer => offer.id === rows[1].id)).toMatchObject({ state: 'live', remainingStock: 60 });
  serverClock.set(rows[1].endsAt);
  expect((await catalog(request)).find(offer => offer.id === rows[1].id)).toMatchObject({ state: 'ended', remainingStock: 60 });
  const ended = await reserve(request, 'demo-offer-002-pooled');
  expect(ended.status()).toBe(409);
  expect(await ended.json()).toMatchObject({ error: { code: 'OFFER_NOT_LIVE' } });
});

test('CAT-04 RUN-03 keeps UTC calendar years and exact filters across the ISO-year boundary', async ({
  database, request, serverClock,
}) => {
  await applyMigrations(database, { seedDemo: true });
  const first = { id: 'demo-offer-001', opening: '2018-12-31T23:59:59.999000Z', ending: '2019-01-05T00:00:00.000000Z' };
  const second = { id: 'demo-offer-002', opening: '2021-01-01T00:00:00.000000Z', ending: '2021-01-08T00:00:00.000000Z' };
  for (const offer of [first, second]) {
    await database.query('UPDATE offers SET drop_opens_at = $2::timestamptz, drop_ends_at = $3::timestamptz WHERE id = $1',
      [offer.id, offer.opening, offer.ending]);
  }
  const years = await database.query(`
    SELECT id, to_char(drop_opens_at AT TIME ZONE 'UTC', 'YYYY') AS calendar,
      to_char(drop_opens_at AT TIME ZONE 'UTC', 'IYYY') AS iso_week_year
    FROM offers WHERE id IN ($1, $2) ORDER BY id
  `, [first.id, second.id]);
  expect(years.rows).toEqual([
    { id: first.id, calendar: '2018', iso_week_year: '2019' },
    { id: second.id, calendar: '2021', iso_week_year: '2020' },
  ]);
  serverClock.set(new Date('2018-12-31T23:59:59.998Z'));
  await signIn(request);
  const before = await catalog(request);
  for (const offer of [first, second]) {
    const actual = before.find(item => item.id === offer.id)!;
    expect(actual).toMatchObject({
      state: 'upcoming', dropOpensAt: offer.opening, dropEndsAt: offer.ending,
    });
    const roundtrip = await database.query('SELECT drop_opens_at = $2::timestamptz AS opening, drop_ends_at = $3::timestamptz AS ending FROM offers WHERE id = $1',
      [offer.id, actual.dropOpensAt, actual.dropEndsAt]);
    expect(roundtrip.rows).toEqual([{ opening: true, ending: true }]);
  }
  const narrow = { q: 'Ember Keep', minPriceMinor: '299', maxPriceMinor: '499' };
  const range = new URLSearchParams({ ...narrow, dropOpensAtFrom: first.opening, dropOpensAtTo: second.opening });
  const filtered = await request.get(`/api/offers?${range}`);
  expect(filtered.status()).toBe(200);
  expect((await filtered.json() as { offers: Offer[] }).offers.map(offer => offer.id).sort()).toEqual([first.id, second.id]);
  const shifted = new URLSearchParams({ ...narrow, dropOpensAtFrom: '2018-12-31T23:59:59.999001Z', dropOpensAtTo: second.opening });
  const beyondFirst = await request.get(`/api/offers?${shifted}`);
  expect(beyondFirst.status()).toBe(200);
  expect((await beyondFirst.json() as { offers: Offer[] }).offers.map(offer => offer.id)).toEqual([second.id]);
  serverClock.set(new Date(first.opening));
  expect((await catalog(request)).find(offer => offer.id === first.id)).toMatchObject({ state: 'live', dropOpensAt: first.opening });
  expect((await reserve(request, `${first.id}-pooled`)).status()).toBe(201);
  serverClock.set(new Date('2020-12-31T23:59:59.999Z'));
  await signIn(request);
  expect((await catalog(request)).find(offer => offer.id === second.id)).toMatchObject({ state: 'upcoming', dropOpensAt: second.opening });
  const early = await reserve(request, `${second.id}-pooled`);
  expect(early.status()).toBe(409);
  expect(await early.json()).toMatchObject({ error: { code: 'OFFER_NOT_LIVE' } });
  serverClock.set(new Date(second.opening));
  expect((await catalog(request)).find(offer => offer.id === second.id)).toMatchObject({ state: 'live', dropOpensAt: second.opening });
  expect((await reserve(request, `${second.id}-pooled`)).status()).toBe(201);
});
