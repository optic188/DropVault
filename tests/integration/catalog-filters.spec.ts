import type { APIRequestContext } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

test.beforeEach(async ({ database, request, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  // Keep the demo accounts and isolate the catalog to the fixtures for each test.
  await database.query(`
    DELETE FROM stock_serials;
    DELETE FROM stocks;
    DELETE FROM offers;
    DELETE FROM games;
    INSERT INTO games (id, name) VALUES ('g1', 'Arena'), ('g2', 'Run'), ('g3', 'Badge Universe');
  `);
  serverClock.set(new Date('2026-11-08T10:00:00Z'));
  const signIn = await request.post('/api/session', {
    data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' },
  });
  expect(signIn.status()).toBe(200);
});

test('CAT-02 filters exact offer IDs by literal name, games, category, price and state', async ({
  database, request, serverClock,
}) => {
  await seedSearchOffers(database);
  await expectOfferIds(request, { q: '  BaDgE  ' }, ['filter-1', 'filter-2', 'filter-3', 'filter-4']);
  await expectOfferIds(request, { q: '50%_kIt' }, ['filter-1', 'filter-3', 'filter-5']);
  await expectOfferIds(request, { q: "o'BRIEN \\" }, ['filter-5']);
  await expectOfferIds(request, { q: '   ' }, allSearchOffers);
  await expectOfferIds(request, { gameIds: 'g1' }, ['filter-1', 'filter-2']);
  const twoGames: [string, string][] = [['gameIds', 'g1'], ['gameIds', 'g2']];
  await expectOfferIds(request, twoGames, ['filter-1', 'filter-2', 'filter-3', 'filter-4']);
  const manyGames = Array.from({ length: 1_000 }, (): [string, string] => ['gameIds', 'g1']);
  manyGames.push(['gameIds', 'g2']);
  await expectOfferIds(request, manyGames, ['filter-1', 'filter-2', 'filter-3', 'filter-4']);
  await expectOfferIds(request, { category: 'skin' }, ['filter-1', 'filter-3', 'filter-5']);
  await expectOfferIds(request, { state: 'upcoming' }, ['filter-3']);
  await expectOfferIds(request, { state: 'ended' }, ['filter-4']);
  await expectOfferIds(request, { state: 'sold out' }, ['filter-5']);
  await expectOfferIds(request, { state: 'live' }, ['filter-1', 'filter-2', 'filter-6']);
  await expectOfferIds(request, { minPriceMinor: '0' }, allSearchOffers);
  await expectOfferIds(request, { maxPriceMinor: '0' }, ['filter-1']);
  await expectOfferIds(request, { minPriceMinor: '0', maxPriceMinor: '0' }, ['filter-1']);
  await expectOfferIds(request, { minPriceMinor: '101' }, ['filter-4', 'filter-5']);
  await expectOfferIds(request, { maxPriceMinor: '100' }, ['filter-1', 'filter-2', 'filter-3', 'filter-6']);
  await expectOfferIds(request, { minPriceMinor: '100', maxPriceMinor: '100' }, ['filter-2', 'filter-3', 'filter-6']);
  await expectOfferIds(request, { minPriceMinor: '9007199254740991', maxPriceMinor: '9007199254740991' }, ['filter-5']);

  await expectOfferIds(request, [
    ...twoGames, ['q', 'badge'], ['category', 'bundle'], ['state', 'live'],
    ['minPriceMinor', '100'], ['maxPriceMinor', '100'],
    ['dropOpensAtFrom', '2026-11-08T09:00:00Z'], ['dropOpensAtTo', '2026-11-08T09:10:00Z'],
  ], ['filter-2']);
  await expectOfferIds(request, { gameIds: 'g2', category: 'bundle' }, []);
  await expectOfferIds(request, { gameIds: 'unknown-game' }, []);

  serverClock.set(new Date('2026-11-08T10:01:00Z'));
  await expectOfferIds(request, { state: 'sold out' }, []);
  await expectOfferIds(request, { state: 'live' }, ['filter-1', 'filter-2', 'filter-5', 'filter-6']);
});

test('CAT-03 filters opening instants at inclusive microsecond bounds across UTC dates', async ({ database, request }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES
      ('date-1-before', 'g1', 'Before', 'skin', 0, 1, '2026-11-08T23:59:59.999997Z', '2026-11-10T00:00:00Z'),
      ('date-2-from', 'g1', 'From', 'skin', 0, 1, '2026-11-08T23:59:59.999998Z', '2026-11-10T00:00:00Z'),
      ('date-3-inside', 'g2', 'Inside', 'skin', 0, 1, '2026-11-09T00:00:00.000000Z', '2026-11-10T00:00:00Z'),
      ('date-4-to', 'g2', 'To', 'skin', 0, 1, '2026-11-09T00:00:00.000001Z', '2026-11-10T00:00:00Z'),
      ('date-5-after', 'g3', 'After', 'skin', 0, 1, '2026-11-09T00:00:00.000002Z', '2026-11-10T00:00:00Z');
  `);
  const from = '2026-11-09T01:59:59.999998+02:00';
  const to = '2026-11-08T19:00:00.000001-05:00';
  await expectOfferIds(request, { dropOpensAtFrom: from, dropOpensAtTo: to }, ['date-2-from', 'date-3-inside', 'date-4-to']);
  await expectOfferIds(request, { dropOpensAtFrom: from }, ['date-2-from', 'date-3-inside', 'date-4-to', 'date-5-after']);
  await expectOfferIds(request, { dropOpensAtTo: to }, ['date-1-before', 'date-2-from', 'date-3-inside', 'date-4-to']);
  await expectOfferIds(request, {
    dropOpensAtFrom: '2026-11-09T00:00:00.000001Z', dropOpensAtTo: to,
  }, ['date-4-to']);
  await expectOfferIds(request, {
    dropOpensAtFrom: '2026-11-09T00:00:00.000002Z', dropOpensAtTo: '2026-11-09T00:01:00Z',
  }, ['date-5-after']);
  await expectOfferIds(request, {
    dropOpensAtFrom: '2026-11-09T00:00:00.0000001Z', dropOpensAtTo: '2026-11-08T19:00:00.0000019-05:00',
  }, ['date-4-to']);
  await expectOfferIds(request, {
    dropOpensAtFrom: '2026-11-09T00:00:00.00000101Z', dropOpensAtTo: '2026-11-08T19:00:00.0000011-05:00',
  }, []);
  await expectOfferIds(request, {
    dropOpensAtFrom: '2026-11-09T00:00Z', dropOpensAtTo: '2026-11-09T00:00:00.000000000Z',
  }, ['date-3-inside']);
});

test('CAT-03 reuses the UTC times published for offers across ISO year boundaries', async ({ request, playwright, apiURL }) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const login = await admin.post('/api/session', {
      data: { email: 'admin@dropvault.test', password: 'DropVault-Demo!' },
    });
    expect(login.status()).toBe(200);

    for (const [dropOpensAt, dropEndsAt, utcOpening] of [
      ['9999-12-31T23:59:00-01:00', '9999-12-31T23:59:01-01:00', '+010000-01-01T00:59:00.000000Z'],
      ['0001-01-01T00:00:00.123456+01:00', '0001-01-01T00:00:01.123456+01:00', '0000-12-31T23:00:00.123456Z'],
    ]) {
      const created = await admin.post('/api/offers', { data: {
        gameId: 'g1', name: 'Year boundary', category: 'skin', priceMinor: 5, perPlayerLimit: 1,
        dropOpensAt, dropEndsAt,
      } });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      const list = await request.get('/api/offers');
      expect(list.status()).toBe(200);
      const { offers }: { offers: { id: string; dropOpensAt: string }[] } = await list.json();
      const published = offers.find(offer => offer.id === id)?.dropOpensAt ?? '';
      expect(published).toBe(utcOpening);
      await expectOfferIds(request, { dropOpensAtFrom: published, dropOpensAtTo: published }, [id]);
    }
  } finally {
    await admin.dispose();
  }
});

test('CAT-02 rejects invalid and inverted filters even with an empty catalog', async ({ request }) => {
  const invalidFilters: Record<string, string>[] = [
    { minPriceMinor: '' },
    { minPriceMinor: '-1' },
    { maxPriceMinor: '1.5' },
    { minPriceMinor: '1e2' },
    { maxPriceMinor: '9007199254740992' },
    { minPriceMinor: '101', maxPriceMinor: '100' },
    { category: 'Skin' },
    { state: 'sold-out' },
    { gameIds: '' },
    { 'gameIds[]': 'g1' },
    { 'q[text]': 'badge' },
    { q: '\0' },
    { dropOpensAtFrom: '2026-11-09T00:00:00' },
    { dropOpensAtTo: '2026-02-29T00:00:00Z' },
    { dropOpensAtFrom: '2026-11-09T00:00:00+16:00' },
    { dropOpensAtTo: '0000-02-30T00:00:00Z' },
    { gameIds: 'unknown-game', dropOpensAtFrom: '2026-11-08T19:00:00.000002-05:00', dropOpensAtTo: '2026-11-09T00:00:00.000001Z' },
    { dropOpensAtFrom: '2026-11-09T00:00:00.00000129Z', dropOpensAtTo: '2026-11-08T19:00:00.00000102-05:00' },
  ];
  for (const filters of invalidFilters) {
    await expectInvalidFilters(request, new URLSearchParams(filters));
  }
  const singleValues = {
    q: 'badge', category: 'skin', state: 'live', minPriceMinor: '0', maxPriceMinor: '100',
    dropOpensAtFrom: '2026-11-09T00:00:00Z', dropOpensAtTo: '2026-11-09T00:00:01Z',
  };
  for (const [name, value] of Object.entries(singleValues)) {
    await expectInvalidFilters(request, new URLSearchParams([[name, value], [name, value]]));
  }
  await expectInvalidFilters(request, new URLSearchParams([['gameIds', 'g1'], ['gameIds', '']]));
});

const allSearchOffers = ['filter-1', 'filter-2', 'filter-3', 'filter-4', 'filter-5', 'filter-6'];

async function seedSearchOffers(database: Pool) {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES
      ('filter-1', 'g1', 'Badge 50%_Kit', 'skin', 0, 1, '2026-11-08T09:00:00Z', '2026-11-09T00:00:00Z'),
      ('filter-2', 'g1', 'Badge 50xxKit', 'bundle', 100, 1, '2026-11-08T09:10:00Z', '2026-11-09T00:00:00Z'),
      ('filter-3', 'g2', 'Badge 50%_Kit Deluxe', 'skin', 100, 1, '2026-11-08T11:00:00Z', '2026-11-09T00:00:00Z'),
      ('filter-4', 'g2', 'Badge Trail', 'battle pass', 101, 1, '2026-11-07T08:00:00Z', '2026-11-08T09:00:00Z'),
      ('filter-5', 'g3', $1, 'skin', 9007199254740991, 1, '2026-11-08T09:00:00Z', '2026-11-09T00:00:00Z'),
      ('filter-6', 'g3', 'Unrelated Pass', 'currency pack', 100, 1, '2026-11-08T09:00:00Z', '2026-11-09T00:00:00Z')
  `, ["Vault 50%_Kit O'Brien \\ Set"]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    SELECT id || '-pool', id, 'pooled', 1 FROM offers;
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('filter-hold', 'demo-player-1', '2026-11-08T09:54:00Z', '2026-11-08T10:01:00Z', 9007199254740991);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('filter-hold', 'filter-5-pool', 'pooled', 1, 9007199254740991);
  `);
}

async function expectOfferIds(request: APIRequestContext, filters: Record<string, string> | [string, string][], ids: string[]) {
  const query = new URLSearchParams(filters);
  const response = await request.get(`/api/offers?${query}`);
  const description = query.toString().slice(0, 200);
  expect(response.status(), description).toBe(200);
  const { offers }: { offers: { id: string }[] } = await response.json();
  expect(offers.map(({ id }) => id).sort(), description).toEqual(ids);
}

async function expectInvalidFilters(request: APIRequestContext, query: URLSearchParams) {
  const response = await request.get(`/api/offers?${query}`);
  expect(response.status(), query.toString()).toBe(400);
  expect(await response.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
}
