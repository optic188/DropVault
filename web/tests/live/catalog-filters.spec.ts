import type { Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

type OfferFixture = readonly [id: string, gameId: string, name: string, category: string, price: number, opens?: string];

test.use({ timezoneId: 'Europe/Warsaw' });

test('CAT-02 combines search, multiple games, category, price and state and clears the filters', async ({ database, page }) => {
  await seedOffers(database, [
    ['filter-zero', 'demo-arena', 'Discount %_ Cache', 'bundle', 0],
    ['filter-mid', 'demo-circuit', 'Discount %_ Engine', 'bundle', 50],
    ['filter-max', 'demo-circuit', 'Discount %_ Relay', 'bundle', 100],
    ['filter-above', 'demo-circuit', 'Discount %_ Premium', 'bundle', 101],
    ['filter-third-game', 'demo-frontier', 'Discount %_ Orbit', 'bundle', 50],
    ['filter-other-category', 'demo-arena', 'Discount %_ Skin', 'skin', 50],
    ['filter-other-state', 'demo-arena', 'Discount %_ Tomorrow', 'bundle', 50, '2026-12-08T11:00:00Z'],
    ['filter-wildcards', 'demo-arena', 'Discount ZZ Cache', 'bundle', 50],
  ]);
  await openCatalog(page);

  await page.getByLabel('Search offers').fill('   dIsCOUnT %_  ');
  await page.getByRole('checkbox', { name: 'Arena Legends' }).check();
  await page.getByRole('checkbox', { name: 'Neon Circuit' }).check();
  await page.getByLabel('Category', { exact: true }).selectOption('bundle');
  await page.getByLabel('State', { exact: true }).selectOption('live');
  const min = page.getByLabel('Minimum price (minor units)');
  const max = page.getByLabel('Maximum price (minor units)');
  await min.fill('0');
  await max.fill('100');

  const combined = await applyFilters(page);
  expect(combined.query.getAll('gameIds')).toEqual(['demo-arena', 'demo-circuit']);
  expect(Object.fromEntries(combined.query)).toMatchObject({
    q: 'dIsCOUnT %_', category: 'bundle', minPriceMinor: '0', maxPriceMinor: '100', state: 'live',
  });
  expect(combined.ids).toEqual(['filter-max', 'filter-mid', 'filter-zero']);
  await expectOfferNames(page, ['Discount %_ Cache', 'Discount %_ Engine', 'Discount %_ Relay']);

  await min.fill('100');
  await max.fill('');
  const lowerBound = await applyFilters(page);
  expect(lowerBound.query.get('minPriceMinor')).toBe('100');
  expect(lowerBound.query.has('maxPriceMinor')).toBe(false);
  expect(lowerBound.ids).toEqual(['filter-above', 'filter-max']);
  await expectOfferNames(page, ['Discount %_ Premium', 'Discount %_ Relay']);

  await max.fill('100');
  expect((await applyFilters(page)).ids).toEqual(['filter-max']);
  await expectOfferNames(page, ['Discount %_ Relay']);

  await max.fill('99');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByRole('group', { name: 'Price' }).getByRole('alert'))
    .toHaveText('Minimum price must be at or below maximum price.');
  await expectOfferNames(page, ['Discount %_ Relay']);

  await min.fill('');
  await max.fill('0');
  const upperBound = await applyFilters(page);
  expect(upperBound.query.has('minPriceMinor')).toBe(false);
  expect(upperBound.query.get('maxPriceMinor')).toBe('0');
  expect(upperBound.ids).toEqual(['filter-zero']);
  await expectOfferNames(page, ['Discount %_ Cache']);

  await page.getByLabel('Category', { exact: true }).selectOption('battle pass');
  expect((await applyFilters(page)).ids).toEqual([]);
  await expect(page.getByRole('status')).toHaveText('No offers found.');
  await expect(page.getByRole('checkbox', { name: 'Arena Legends' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Starfall Frontier' })).toBeVisible();

  const cleared = await applyFilters(page, 'Clear filters');
  expect(cleared.query.size).toBe(0);
  expect(cleared.ids).toHaveLength(158);
  await expect(page.getByRole('checkbox')).toHaveCount(3);
  await expect(page.getByRole('checkbox', { name: 'Arena Legends' })).not.toBeChecked();
  await expect(page.getByLabel('Search offers')).toHaveValue('');
  await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(158);
});

test('CAT-03 sets both UTC bounds together and updates the result when the time changes', async ({ database, page }) => {
  await seedOffers(database, [
    ['filter-time-before', 'demo-arena', 'UTC Timing before', 'skin', 500, '2026-12-08T11:59:59.999Z'],
    ['filter-time-lower', 'demo-arena', 'UTC Timing lower', 'skin', 500, '2026-12-08T12:00:00Z'],
    ['filter-time-middle', 'demo-arena', 'UTC Timing middle', 'skin', 500, '2026-12-08T12:30:00Z'],
    ['filter-time-upper', 'demo-arena', 'UTC Timing upper', 'skin', 500, '2026-12-08T13:00:00Z'],
    ['filter-time-after', 'demo-arena', 'UTC Timing after', 'skin', 500, '2026-12-08T13:00:00.001Z'],
  ]);
  await openCatalog(page);

  const opening = page.getByRole('group', { name: 'Opening time (UTC)' });
  await expect(opening).toHaveCount(1);
  const from = opening.getByLabel('From', { exact: true });
  const to = opening.getByLabel('To', { exact: true });
  await expect(from).toHaveAttribute('type', 'datetime-local');
  await expect(to).toHaveAttribute('type', 'datetime-local');
  await page.getByLabel('Search offers').fill('UTC Timing');
  await from.fill('2026-12-08T12:00');
  await to.fill('2026-12-08T13:00');

  const both = await applyFilters(page);
  expect(both.query.get('dropOpensAtFrom')).toBe('2026-12-08T12:00:00.000Z');
  expect(both.query.get('dropOpensAtTo')).toBe('2026-12-08T13:00:00.000Z');
  expect(both.ids).toEqual(['filter-time-lower', 'filter-time-middle', 'filter-time-upper']);
  await expectOfferNames(page, ['UTC Timing lower', 'UTC Timing middle', 'UTC Timing upper']);
  const upperRow = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'UTC Timing upper' }) });
  await expect(upperRow.locator('time')).toHaveAttribute('datetime', '2026-12-08T13:00:00.000Z');
  await expect(upperRow.locator('time')).toHaveText(/Z$/);

  await from.fill('2026-12-08T12:30');
  const changedTime = await applyFilters(page);
  expect(changedTime.query.get('dropOpensAtFrom')).toBe('2026-12-08T12:30:00.000Z');
  expect(changedTime.ids).toEqual(['filter-time-middle', 'filter-time-upper']);
  await expectOfferNames(page, ['UTC Timing middle', 'UTC Timing upper']);

  await to.fill('2026-12-08T12:30');
  expect((await applyFilters(page)).ids).toEqual(['filter-time-middle']);
  await expectOfferNames(page, ['UTC Timing middle']);

  await from.fill('');
  await to.fill('2026-12-08T13:00');
  const upperBound = await applyFilters(page);
  expect(upperBound.query.has('dropOpensAtFrom')).toBe(false);
  expect(upperBound.query.get('dropOpensAtTo')).toBe('2026-12-08T13:00:00.000Z');
  expect(upperBound.ids).toEqual(['filter-time-before', 'filter-time-lower', 'filter-time-middle', 'filter-time-upper']);
  await expectOfferNames(page, ['UTC Timing before', 'UTC Timing lower', 'UTC Timing middle', 'UTC Timing upper']);

  let newRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/offers') newRequests += 1;
  });
  await from.fill('2026-12-08T14:00');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(opening.getByRole('alert')).toHaveText('Opening start must be at or before opening end.');
  expect(newRequests).toBe(0);
  await expectOfferNames(page, ['UTC Timing before', 'UTC Timing lower', 'UTC Timing middle', 'UTC Timing upper']);
});

test('CAT-02 clearing filters cancels a pending filtered request', async ({ database, page }) => {
  await seedOffers(database, []);
  await openCatalog(page);

  const isPendingQuery = (url: URL) => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Delayed query';
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(isPendingQuery, async route => {
    pending.resolve();
    await release.promise;
    await route.continue();
  });

  try {
    await page.getByLabel('Search offers').fill('Delayed query');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await pending.promise;
    await expect(page.getByRole('status')).toHaveText('Loading offers…');

    const [cleared, aborted] = await Promise.all([
      applyFilters(page, 'Clear filters'),
      page.waitForEvent('requestfailed', { predicate: request => isPendingQuery(new URL(request.url())) }),
    ]);
    expect(cleared.query.size).toBe(0);
    expect(aborted.failure()?.errorText).toBe('net::ERR_ABORTED');
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(150);
  } finally {
    release.resolve();
  }
});

test('CAT-02 refreshes the game options when a new game gains its first offer', async ({ database, page }) => {
  await seedOffers(database, []);
  await database.query("INSERT INTO games (id, name) VALUES ('filter-fresh-game', 'Fresh Filter Game')");
  await openCatalog(page);
  const option = page.getByRole('checkbox', { name: 'Fresh Filter Game', exact: true });
  await expect(option).toHaveCount(0);

  await page.getByLabel('Search offers').fill('Nothing in the fixture');
  expect((await applyFilters(page)).ids).toEqual([]);
  await seedOffers(database, [['filter-fresh-offer', 'filter-fresh-game', 'Fresh Filter Offer', 'bundle', 5]]);

  const cleared = await applyFilters(page, 'Clear filters');
  expect(cleared.ids).toContain('filter-fresh-offer');
  await expect(option).toBeVisible();
  await option.check();
  expect((await applyFilters(page)).ids).toEqual(['filter-fresh-offer']);
});

async function seedOffers(database: Pool, offers: readonly OfferFixture[]) {
  await applyMigrations(database, { seedDemo: true });
  for (const [id, gameId, name, category, price, opens = '2026-12-08T09:00:00Z'] of offers) {
    await database.query(`
      WITH inserted AS (
        INSERT INTO offers (id, game_id, name, category, price_minor, drop_opens_at, drop_ends_at, per_player_limit)
        VALUES ($1, $2, $3, $4, $5, $6, '2026-12-10T00:00:00Z', 2)
        RETURNING id
      )
      INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
      SELECT id || '-stock', id, 'pooled', 3 FROM inserted
    `, [id, gameId, name, category, price, opens]);
  }
}

test('CAT-02 retries a failed filtered request with the same search', async ({ database, page }) => {
  await seedOffers(database, [
    ['filter-retry', 'demo-arena', 'Retry Fixture Bundle', 'bundle', 500],
    ['filter-unrelated', 'demo-circuit', 'Unrelated Fixture Bundle', 'bundle', 500],
  ]);
  await openCatalog(page);

  const search = page.getByLabel('Search offers');
  await search.fill('Retry Fixture');
  await page.route(url => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Retry Fixture',
    route => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not load offers.');
  await expect(search).toHaveValue('Retry Fixture');

  const result = await applyFilters(page, 'Try again');
  expect(result.query.get('q')).toBe('Retry Fixture');
  expect(result.ids).toEqual(['filter-retry']);
  await expectOfferNames(page, ['Retry Fixture Bundle']);
});

async function openCatalog(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('table', { name: 'Offers' })).toBeVisible();
}

async function applyFilters(page: Page, action: 'Apply filters' | 'Clear filters' | 'Try again' = 'Apply filters') {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/offers'),
    page.getByRole('button', { name: action }).click(),
  ]);
  expect(response.status()).toBe(200);
  const { offers }: { offers: { id: string }[] } = await response.json();
  return { query: new URL(response.url()).searchParams, ids: offers.map(offer => offer.id).sort() };
}

async function expectOfferNames(page: Page, names: string[]) {
  const table = page.getByRole('table', { name: 'Offers' });
  await expect(table.getByRole('rowheader')).toHaveCount(names.length);
  for (const name of names) await expect(table.getByRole('rowheader', { name, exact: true })).toBeVisible();
}
