import type { Locator, Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { confirmReservationPayment } from '../../../tests/fixtures.ts';
import { expect, test } from './fixtures.ts';

const demoPassword = 'DropVault-Demo!';
const adminEmail = 'admin@dropvault.test';
const playerEmail = 'player1@dropvault.test';
const listPath = '/api/admin/offers';
const detailPath = `${listPath}/admin-main/stocks`;
const liveOpening = new Date('2026-12-08T09:00:00Z');
const liveClosing = new Date('2026-12-08T11:00:00Z');

type Counts = readonly [number, number, number];

test.use({ timezoneId: 'Europe/Warsaw' });

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('ADM-01 creates an offer and both stock types from Back office', async ({ apiURL, database, page, playwright, serverClock }) => {
  await database.query('INSERT INTO games (id, name) VALUES ($1, $2)', ['admin-test-game', 'New Fixture Game']);
  await freezeBrowserClock(page, serverClock.now());
  await signIn(page, adminEmail);
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  const create = page.getByRole('region', { name: 'Create offer' });
  await expect(create).toBeVisible();

  await create.getByLabel('Game').selectOption({ label: 'New Fixture Game' });
  await create.getByLabel('Offer name').fill('Back office fixture offer');
  await create.getByLabel('Category').selectOption('bundle');
  await create.getByLabel('Price (minor units)').fill('0');
  await create.getByLabel('Opens (UTC)').fill('2026-12-08T09:00');
  await create.getByLabel('Ends (UTC)').fill('2026-12-08T08:00');
  await create.getByLabel('Limit per player').fill('12');
  await create.getByRole('button', { name: 'Create offer' }).click();
  await expect(create.getByRole('alert')).toHaveText('Enter valid UTC times with the end after the opening.');
  await expect(create.getByLabel('Offer name')).toHaveValue('Back office fixture offer');
  const rejected = await database.query('SELECT id FROM offers WHERE name = $1', ['Back office fixture offer']);
  expect(rejected.rowCount).toBe(0);
  await create.getByLabel('Ends (UTC)').fill('2026-12-08T11:00');

  const [created] = await Promise.all([
    waitForResponse(page, '/api/offers', 'POST'),
    create.getByRole('button', { name: 'Create offer' }).click(),
  ]);
  expect(created.status()).toBe(201);
  const expectedOffer = { gameId: 'admin-test-game', name: 'Back office fixture offer', category: 'bundle', priceMinor: 0 };
  const expectedSchedule = { dropOpensAt: liveOpening.toISOString(), dropEndsAt: liveClosing.toISOString() };
  expect(created.request().postDataJSON()).toEqual({ ...expectedOffer, ...expectedSchedule, perPlayerLimit: 12 });
  const saved = await created.json();
  expect(saved).toMatchObject({ ...expectedOffer, id: expect.any(String), perPlayerLimit: 12 });
  expect(Date.parse(saved.dropOpensAt)).toBe(liveOpening.getTime());
  expect(Date.parse(saved.dropEndsAt)).toBe(liveClosing.getTime());
  const { id } = saved;

  const selected = page.getByRole('button', { name: 'Back office fixture offer', exact: true });
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  const stock = page.getByRole('region', { name: 'Stock cards for Back office fixture offer' });
  await expect(stock.getByText('No stock cards yet.')).toBeVisible();
  let numberedCardId = '';
  for (const [stockType, stockQuantity] of [['pooled', 5], ['numbered', 3]] as const) {
    await stock.getByLabel('Stock type').selectOption(stockType);
    await stock.getByLabel('Quantity').fill(String(stockQuantity));
    const [response] = await Promise.all([
      waitForResponse(page, `/api/offers/${id}/stocks`, 'POST'),
      stock.getByRole('button', { name: 'Add stock card' }).click(),
    ]);
    expect(response.status()).toBe(201);
    const card = await response.json();
    expect(card).toMatchObject({
      id: expect.any(String), offerId: id, stockType, stockQuantity, available: stockQuantity, reserved: 0, sold: 0,
    });
    if (stockType === 'numbered') numberedCardId = card.id;
    await expect(stock.getByRole('row', { name: new RegExp(stockType, 'i') }).getByRole('cell')).toHaveText([
      String(stockQuantity), String(stockQuantity), '0', '0',
    ]);
  }

  const offerRow = page.getByRole('row').filter({ has: selected });
  await expectCounts(offerRow, [8, 0, 0]);
  await expect(offerRow.locator('time').nth(0)).toHaveAttribute('datetime', liveOpening.toISOString());
  await expect(offerRow.locator('time').nth(1)).toHaveAttribute('datetime', liveClosing.toISOString());
  const serials = await database.query('SELECT serial_number FROM stock_serials WHERE stock_id = $1 ORDER BY serial_number', [numberedCardId]);
  expect(serials.rows).toEqual([{ serial_number: 1 }, { serial_number: 2 }, { serial_number: 3 }]);

  const player = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const login = await player.post('/api/session', { data: { email: playerEmail, password: demoPassword } });
    expect(login.status()).toBe(200);
    const catalog = await player.get('/api/offers');
    expect(catalog.status()).toBe(200);
    expect((await catalog.json()).offers).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...expectedOffer, id, gameName: 'New Fixture Game', remainingStock: 8 }),
    ]));
  } finally {
    await player.dispose();
  }
});

test('ADM-01 displays offer times across the limits of HTML calendar years', async ({ page }) => {
  await signIn(page, adminEmail);
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  const name = 'Offer spanning HTML calendar years';
  const response = await page.request.post('/api/offers', { data: {
    gameId: 'demo-arena',
    name,
    category: 'bundle',
    priceMinor: 500,
    dropOpensAt: '0001-01-01T00:00:00.123456+01:00',
    dropEndsAt: '9999-12-31T23:00:00.123457-01:00',
    perPlayerLimit: 1,
  } });
  expect(response.status()).toBe(201);

  await page.reload();
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
  await expect(row.getByText('0000-12-31T23:00:00.123456Z', { exact: true })).toBeVisible();
  const time = row.locator('time');
  await expect(time).toHaveCount(1);
  await expect(time).toHaveText('+010000-01-01T00:00:00.123457Z');
  await expect(time).toHaveAttribute('datetime', '010000-01-01T00:00:00.123Z');
});

test('ADM-01 refreshes a reselected offer when its stock creation finishes', async ({ database, page, serverClock }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at) VALUES
      ('admin-delayed', 'demo-arena', 'Delayed stock offer', 'bundle', 500, 10, $1, $2),
      ('admin-alternate', 'demo-arena', 'Alternate stock offer', 'bundle', 500, 10, $1, $2)
  `, [liveOpening, liveClosing]);
  await freezeBrowserClock(page, serverClock.now());
  await signIn(page, adminEmail);
  const first = page.getByRole('button', { name: 'Delayed stock offer', exact: true });
  const other = page.getByRole('button', { name: 'Alternate stock offer', exact: true });
  const region = page.getByRole('region', { name: 'Stock cards for Delayed stock offer' });
  await first.click();
  await expect(region.getByText('No stock cards yet.')).toBeVisible();

  const pendingStock = Promise.withResolvers<void>();
  const requestedStock = Promise.withResolvers<void>();
  await page.route('**/api/offers/admin-delayed/stocks', async route => {
    requestedStock.resolve();
    await pendingStock.promise;
    await route.continue();
  });
  await region.getByLabel('Quantity').fill('2');
  const creation = waitForResponse(page, '/api/offers/admin-delayed/stocks', 'POST');
  try {
    await region.getByRole('button', { name: 'Add stock card' }).click();
    await requestedStock.promise;
    await other.click();
    await expect(region).toHaveCount(0);
    await first.click();
    await expect(region.getByText('No stock cards yet.')).toBeVisible();
  } finally {
    pendingStock.resolve();
  }

  expect((await creation).status()).toBe(201);
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expectCounts(region.getByRole('row', { name: /pooled/i }), [2, 0, 0]);
});

test('ADM-02 refreshes selected cards and list counters every five seconds', async ({ apiURL, baseURL, browser, database, page, playwright, providerURL, serverClock }) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at) VALUES
      ('admin-main', 'demo-arena', 'Main counter offer', 'bundle', 500, 10, $1, $2),
      ('admin-control', 'demo-arena', 'Control counter offer', 'bundle', 500, 10, $1, $2)
  `, [liveOpening, liveClosing]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES
      ('admin-pooled', 'admin-main', 'pooled', 5), ('admin-numbered', 'admin-main', 'numbered', 3),
      ('admin-control-pooled', 'admin-control', 'pooled', 4);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'admin-numbered', generate_series(1, 3);
  `);

  const now = serverClock.now();
  const controlContext = await browser.newContext({ baseURL });
  const player = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const controlPage = await controlContext.newPage();
    await freezeBrowserClock(page, now);
    await freezeBrowserClock(controlPage, now);
    await signIn(page, adminEmail);
    await signIn(controlPage, adminEmail);
    const selectMain = page.getByRole('button', { name: 'Main counter offer', exact: true });
    await selectMain.click();
    const region = page.getByRole('region', { name: 'Stock cards for Main counter offer' });
    const pooled = region.getByRole('row').filter({ hasText: 'admin-pooled' });
    const numbered = region.getByRole('row').filter({ hasText: 'admin-numbered' });
    const mainRow = page.getByRole('row').filter({ has: selectMain });
    const selectControl = page.getByRole('button', { name: 'Control counter offer', exact: true });
    const controlRow = page.getByRole('row').filter({ has: selectControl });
    await controlPage.getByRole('button', { name: 'Control counter offer', exact: true }).click();
    const controlCard = controlPage.getByRole('region', { name: 'Stock cards for Control counter offer' })
      .getByRole('row').filter({ hasText: 'admin-control-pooled' });
    const checkVisible = async (pooledCounts: Counts, numberedCounts: Counts, aggregate: Counts) => {
      await expectCounts(pooled, pooledCounts);
      await expectCounts(numbered, numberedCounts);
      await expectCounts(mainRow, aggregate);
      await expectCounts(controlRow, [4, 0, 0]);
      await expectCounts(controlCard, [4, 0, 0]);
      await expect(selectMain).toHaveAttribute('aria-pressed', 'true');
    };

    await checkVisible([5, 0, 0], [3, 0, 0], [8, 0, 0]);
    await page.getByLabel('Offer name').fill('Unsubmitted name');
    await region.getByLabel('Quantity').fill('7');

    async function checkPoll(pooledCounts: Counts, numberedCounts: Counts, aggregate: Counts) {
      const [list, detail, controlDetail] = await Promise.all([
        waitForResponse(page, listPath, 'GET'),
        waitForResponse(page, detailPath, 'GET'),
        waitForResponse(controlPage, `${listPath}/admin-control/stocks`, 'GET'),
        page.clock.runFor(5_000),
        controlPage.clock.runFor(5_000),
      ]);
      expect(list.status()).toBe(200);
      expect(detail.status()).toBe(200);
      expect(controlDetail.status()).toBe(200);
      const offers = (await list.json()).offers;
      const main = offers.find((offer: { id: string }) => offer.id === 'admin-main');
      expect(main).toMatchObject({ state: 'live', stock: countObject(aggregate) });
      expect(Date.parse(main.dropOpensAt)).toBe(liveOpening.getTime());
      expect(Date.parse(main.dropEndsAt)).toBe(liveClosing.getTime());
      const controlOffer = offers.find((offer: { id: string }) => offer.id === 'admin-control');
      expect(controlOffer).toMatchObject({ state: 'live', stock: countObject([4, 0, 0]) });
      expect(Date.parse(controlOffer.dropOpensAt)).toBe(liveOpening.getTime());
      expect(Date.parse(controlOffer.dropEndsAt)).toBe(liveClosing.getTime());
      const detailPayload = await detail.json();
      expect(detailPayload.offerId).toBe('admin-main');
      expect(detailPayload.stocks).toHaveLength(2);
      expect(detailPayload.stocks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'admin-pooled', ...countObject(pooledCounts) }),
        expect.objectContaining({ id: 'admin-numbered', ...countObject(numberedCounts) }),
      ]));

      const control = await page.request.get(`${listPath}/admin-control/stocks`);
      expect(control.status()).toBe(200);
      expect(await control.json()).toEqual({
        offerId: 'admin-control', stocks: [{
          id: 'admin-control-pooled', offerId: 'admin-control', stockType: 'pooled', stockQuantity: 4, ...countObject([4, 0, 0]),
        }],
      });
      await checkVisible(pooledCounts, numberedCounts, aggregate);
      await expect(page.getByLabel('Offer name')).toHaveValue('Unsubmitted name');
      await expect(region.getByLabel('Quantity')).toHaveValue('7');
    }

    expect((await player.post('/api/session', { data: { email: playerEmail, password: demoPassword } })).status()).toBe(200);
    const reserve = async (quantity: number, serial: number) => {
      const response = await player.post('/api/reservations', { data: { items: [
        { stockId: 'admin-pooled', selection: { mode: 'pooled', quantity } },
        { stockId: 'admin-numbered', selection: { mode: 'serials', serials: [serial] } },
      ] } });
      expect(response.status()).toBe(201);
      return await response.json() as { reservationId: string; expiresAt: string };
    };

    await checkPoll([5, 0, 0], [3, 0, 0], [8, 0, 0]);
    const first = await reserve(2, 1);
    await checkPoll([3, 2, 0], [2, 1, 0], [5, 3, 0]);
    await confirmReservationPayment(player, providerURL, first.reservationId);
    await checkPoll([3, 0, 2], [2, 0, 1], [5, 0, 3]);
    const second = await reserve(1, 2);
    await checkPoll([2, 1, 2], [1, 1, 1], [3, 2, 3]);
    serverClock.set(new Date(second.expiresAt));
    await checkPoll([3, 0, 2], [2, 0, 1], [5, 0, 3]);
    await selectControl.click();
    await expectCounts(page.getByRole('region', { name: 'Stock cards for Control counter offer' }).getByRole('row').filter({ hasText: 'admin-control-pooled' }), [4, 0, 0]);
  } finally {
    await Promise.all([player.dispose(), controlContext.close()]);
  }
});

test('ADM-04 hides Back office and denies the offer endpoints to guests and players', async ({ database, page }) => {
  const requestOffers = () => Promise.all([
    page.request.get(listPath),
    page.request.get(`${listPath}/demo-offer-001/stocks`),
    page.request.post('/api/offers', { data: {
      gameId: 'demo-arena', name: 'Denied fixture offer', category: 'bundle', priceMinor: 500,
      dropOpensAt: liveOpening.toISOString(), dropEndsAt: liveClosing.toISOString(), perPlayerLimit: 1,
    } }),
    page.request.post('/api/offers/demo-offer-001/stocks', { data: { stockType: 'numbered', stockQuantity: 1 } }),
  ]);

  await page.goto('/admin');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Back office' })).toHaveCount(0);
  for (const response of await requestOffers()) {
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });
  }

  await signIn(page, playerEmail);
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Back office' })).toHaveCount(0);
  for (const response of await requestOffers()) {
    expect(response.status()).toBe(403);
    expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message: expect.any(String) } });
  }

  expect((await database.query("SELECT id FROM offers WHERE name = 'Denied fixture offer'")).rowCount).toBe(0);
  expect((await database.query("SELECT id FROM stocks WHERE offer_id = 'demo-offer-001'")).rowCount).toBe(2);
});

test('ADM-04 keeps a new session when an earlier administrator request returns 401', async ({ page, serverClock }) => {
  await freezeBrowserClock(page, serverClock.now());
  await signIn(page, adminEmail);
  const offerName = 'Ember Keep Starter Credits';
  await page.getByRole('button', { name: offerName, exact: true }).click();
  const stock = page.getByRole('region', { name: `Stock cards for ${offerName}` });
  const createPath = '/api/offers/demo-offer-001/stocks';
  const received = Promise.withResolvers<number>();
  const deliver = Promise.withResolvers<void>();

  await page.route(`**${createPath}`, async route => {
    serverClock.set(new Date(serverClock.now().getTime() + 24 * 60 * 60_000));
    const response = await route.fetch();
    received.resolve(response.status());
    await deliver.promise;
    await route.fulfill({ response });
  });

  try {
    await stock.getByLabel('Quantity').fill('1');
    await stock.getByRole('button', { name: 'Add stock card' }).click();
    expect(await received.promise).toBe(401);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await submitSignIn(page, playerEmail);
    const storefront = page.getByRole('heading', { name: 'Storefront' });
    await expect(storefront).toBeVisible();

    const lateResponse = waitForResponse(page, createPath, 'POST');
    deliver.resolve();
    expect(await (await lateResponse).json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    await page.clock.runFor(100);
    await expect(storefront).toBeVisible();
    const session = await page.request.get('/api/session');
    expect(await session.json()).toEqual({ userId: 'demo-player-1', role: 'player' });
  } finally {
    deliver.resolve();
  }
});

test('ADM-04 leaves Back office when another tab signs in as a player', async ({ page, context, serverClock }) => {
  await freezeBrowserClock(page, serverClock.now());
  await signIn(page, adminEmail);
  const offerName = 'Ember Keep Starter Credits';
  const adminList = page.getByRole('region', { name: 'Offer list' });
  const cards = page.getByRole('region', { name: `Stock cards for ${offerName}` });
  await adminList.getByRole('button', { name: offerName, exact: true }).click();
  await expect(cards.getByRole('table')).toBeVisible();

  const otherTab = await context.newPage();
  try {
    expect((await otherTab.request.delete('/api/session')).status()).toBe(204);
    const login = await otherTab.request.post('/api/session', { data: { email: playerEmail, password: demoPassword } });
    expect(login.status()).toBe(200);
    expect(await login.json()).toEqual({ userId: 'demo-player-1', role: 'player' });

    const stockPath = `${listPath}/demo-offer-001/stocks`;
    const denied = page.waitForResponse(response => {
      const path = new URL(response.url()).pathname;
      return response.status() === 403 && response.request().method() === 'GET'
        && (path === listPath || path === stockPath);
    });
    await page.clock.runFor(5_000);
    await denied;
    await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === '/');
    await expect(adminList).toHaveCount(0);
    await expect(cards).toHaveCount(0);
  } finally {
    await otherTab.close();
  }
});

async function signIn(page: Page, email: string) {
  await page.goto('/admin');
  await submitSignIn(page, email);
}

async function submitSignIn(page: Page, email: string) {
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(demoPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

function waitForResponse(page: Page, path: string, method: 'GET' | 'POST') {
  return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
}

async function freezeBrowserClock(page: Page, instant: Date) {
  await page.clock.install({ time: instant });
  await page.clock.pauseAt(new Date(instant.getTime() + 1_000));
}

function countObject([available, reserved, sold]: Counts) {
  return { available, reserved, sold };
}

async function expectCounts(row: Locator, counts: Counts) {
  const cells = row.getByRole('cell');
  await Promise.all(counts.map((count, index) => expect(cells.nth(index - 3)).toHaveText(String(count))));
}
