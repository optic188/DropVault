import type { Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const offerId = 'cat07%2Farena';
const offerName = 'CAT-07 Stock Fixture Arena';
const otherOfferName = 'CAT-07 Stock Fixture Circuit';
const detailPath = `/offers/${encodeURIComponent(offerId)}`;
const stocksPath = `/api${detailPath}/stocks`;
const demoPassword = 'DropVault-Demo!';

const stockCards = [
  { id: 'cat07-arena-pooled', offerId, stockType: 'pooled', stockQuantity: 7, available: 5 },
  { id: 'cat07-arena-numbered', offerId, stockType: 'numbered', stockQuantity: 4, available: 3 },
];

test.beforeEach(async ({ database }) => {
  await seedCatalog(database);
});

test('CAT-07 opens only the selected offer cards from the filtered catalog and by direct URL', async ({ page }) => {
  await signIn(page);

  const catalog = page.getByRole('table', { name: 'Offers' });
  await expect(catalog.getByRole('rowheader')).toHaveCount(153);
  await page.getByLabel('Search offers').fill('CAT-07 Stock Fixture');
  const [filteredResponse] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/offers' && url.searchParams.get('q') === 'CAT-07 Stock Fixture';
    }),
    page.getByRole('button', { name: 'Apply filters' }).click(),
  ]);
  expect(filteredResponse.status()).toBe(200);
  const { offers }: { offers: { id: string; gameId: string; remainingStock: number }[] } = await filteredResponse.json();
  expect(offers.map(offer => offer.id).sort()).toEqual([offerId, 'cat07-circuit']);
  expect(offers.map(offer => offer.gameId).sort()).toEqual(['demo-arena', 'demo-circuit']);
  await expect(catalog.getByRole('rowheader')).toHaveCount(2);
  await expect(catalog.getByRole('rowheader', { name: otherOfferName, exact: true })).toBeVisible();

  const offer = catalog.getByRole('link', { name: offerName, exact: true });
  await expect(offer).toHaveAttribute('href', detailPath);
  const [stocksResponse] = await Promise.all([waitForStocks(page), offer.click()]);
  await expect(page).toHaveURL(url => url.pathname === detailPath);
  expect(stocksResponse.status()).toBe(200);
  const payload: { offerId: string; stocks: typeof stockCards } = await stocksResponse.json();
  expect(payload).toEqual({ offerId, stocks: expect.arrayContaining(stockCards) });
  expect(payload.stocks).toHaveLength(stockCards.length);
  const available = payload.stocks.reduce((total, stock) => total + stock.available, 0);
  expect(offers.find(offer => offer.id === offerId)?.remainingStock).toBe(available);
  await expectOfferStocks(page);

  await page.getByRole('link', { name: 'Back to catalog' }).click();
  await expect(page).toHaveURL(url => url.pathname === '/');
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  const [directResponse] = await Promise.all([waitForStocks(page), page.goto(detailPath)]);
  expect(directResponse.status()).toBe(200);
  expect(await directResponse.json()).toEqual(payload);
  await expectOfferStocks(page);
});

test('CAT-07 distinguishes empty and missing offers and retries a failed stock request', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  const [empty] = await Promise.all([
    waitForStocks(page, '/api/offers/cat07-empty/stocks'),
    page.goto('/offers/cat07-empty'),
  ]);
  expect(empty.status()).toBe(200);
  expect(await empty.json()).toEqual({ offerId: 'cat07-empty', stocks: [] });
  await expect(page.getByRole('status')).toHaveText('No stock cards yet.');

  const [missing] = await Promise.all([
    waitForStocks(page, '/api/offers/cat07-missing/stocks'),
    page.goto('/offers/cat07-missing'),
  ]);
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  await expect(page.getByRole('alert')).toHaveText('Offer not found.');

  const matchesStocks = (url: URL) => url.pathname === stocksPath;
  const release = Promise.withResolvers<void>();
  await page.route(matchesStocks, async route => {
    await release.promise;
    await route.abort('failed');
  });
  try {
    await page.goto(detailPath);
    await expect(page.getByRole('status')).toHaveText('Loading stock cards…');
  } finally {
    release.resolve();
  }
  await expect(page.getByRole('alert')).toHaveText('Could not load stock cards.');
  await page.unroute(matchesStocks);

  const [retried] = await Promise.all([waitForStocks(page), page.getByRole('button', { name: 'Try again' }).click()]);
  expect(retried.status()).toBe(200);
  await expectOfferStocks(page);
});

test('CAT-07 guards direct stock links and refreshes a changed player role', async ({ page }) => {
  let stockReads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === stocksPath) stockReads += 1;
  });

  await page.goto(detailPath);
  await expect(page).toHaveURL(url => url.pathname === '/login');
  expect(stockReads).toBe(0);

  await signIn(page);
  const offer = page.getByRole('link', { name: offerName, exact: true });
  await expect(offer).toBeVisible();
  const signedInAsAdmin = await page.request.post('/api/session', {
    data: { email: 'admin@dropvault.test', password: demoPassword },
  });
  expect(signedInAsAdmin.status()).toBe(200);

  const [forbidden] = await Promise.all([waitForStocks(page), offer.click()]);
  expect(forbidden.status()).toBe(403);
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  const readsAfterRoleChange = stockReads;

  await page.goto(detailPath);
  await expect(page).toHaveURL(url => url.pathname === '/admin');
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  expect(stockReads).toBe(readsAfterRoleChange);
});

test('CAT-07 returns to sign in if the player session expires before reading cards', async ({ page, serverClock }) => {
  await signIn(page);
  const offer = page.getByRole('link', { name: offerName, exact: true });
  await expect(offer).toBeVisible();
  serverClock.set(new Date(serverClock.now().getTime() + 24 * 60 * 60 * 1000));

  const [expired] = await Promise.all([waitForStocks(page), offer.click()]);
  expect(expired.status()).toBe(401);
  expect(await expired.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  await expect(page).toHaveURL(url => url.pathname === '/login');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

function waitForStocks(page: Page, path = stocksPath) {
  return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'GET');
}

async function expectOfferStocks(page: Page) {
  await expect(page.getByRole('heading', { name: 'Offer stocks' })).toBeVisible();
  const cards = page.getByRole('list', { name: 'Stock cards' });
  await expect(cards.getByRole('listitem')).toHaveCount(stockCards.length);
  for (const stock of stockCards) {
    const card = cards.getByRole('listitem').filter({ hasText: stock.id });
    await expect(card.getByRole('heading')).toHaveText(stock.stockType === 'pooled' ? 'Pooled' : 'Numbered');
    await expect(card.getByRole('definition')).toHaveText([String(stock.stockQuantity), String(stock.available)]);
  }
  await expect(cards.getByText('cat07-circuit-pooled')).toHaveCount(0);
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill(demoPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function seedCatalog(database: Pool) {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, drop_opens_at, drop_ends_at, per_player_limit)
    VALUES ($1, 'demo-arena', $2, 'bundle', 500, '2026-12-08T09:00:00Z', '2026-12-08T12:00:00Z', 5),
           ('cat07-circuit', 'demo-circuit', $3, 'bundle', 500, '2026-12-08T09:00:00Z', '2026-12-08T12:00:00Z', 5),
           ('cat07-empty', 'demo-arena', 'Unstocked fixture', 'bundle', 500, '2026-12-08T09:00:00Z', '2026-12-08T12:00:00Z', 5)
  `, [offerId, offerName, otherOfferName]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('cat07-arena-pooled', $1, 'pooled', 7),
           ('cat07-arena-numbered', $1, 'numbered', 4),
           ('cat07-circuit-pooled', 'cat07-circuit', 'pooled', 12)
  `, [offerId]);
  await database.query(`
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'cat07-arena-numbered', generate_series(1, 4);
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('cat07-held', 'demo-player-2', '2026-12-08T09:59:00Z', '2026-12-08T10:14:00Z', 1500);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('cat07-held', 'cat07-arena-pooled', 'pooled', 2, 500),
           ('cat07-held', 'cat07-arena-numbered', 'numbered', NULL, 500);
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ('cat07-held', 'cat07-arena-numbered', 2);
  `);
}
