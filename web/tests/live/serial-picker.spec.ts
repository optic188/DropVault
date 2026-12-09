import type { Locator, Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const demoPassword = 'DropVault-Demo!';
const offerId = 'demo-offer-001';
const stockId = `${offerId}-numbered`;
const serialPath = `/api/stocks/${stockId}/serials`;
const expiry = new Date('2026-12-08T10:01:00Z');

test.beforeEach(async ({ database }) => {
  await seedSerialStates(database);
});

test('INV-02 shows each serial state for two players and supports keyboard selection', async ({ browser, baseURL, page }) => {
  await signIn(page, 'player1@dropvault.test');
  const firstResponse = await openSerials(page, stockId);
  expect(firstResponse.status()).toBe(200);
  expect(await firstResponse.json()).toEqual(expectedSerials('reserved_by_me', 'reserved_by_other'));

  const grid = page.getByRole('grid', { name: 'Serial numbers' });
  const serial = (number: number, status: string) => grid.getByRole('button', { name: `${number} ${status}`, exact: true });
  await expect(grid.getByRole('gridcell')).toHaveCount(10);
  await page.getByRole('button', { name: 'Refresh' }).focus();
  await page.keyboard.press('Tab');
  await expect(serial(1, 'Free')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(serial(1, 'Free')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Enter');
  await expect(serial(1, 'Free')).toHaveAttribute('aria-pressed', 'false');

  await page.keyboard.press('ArrowRight');
  await expect(serial(2, 'Reserved by me')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(serial(2, 'Reserved by me')).toHaveAttribute('aria-disabled', 'true');
  await expect(serial(2, 'Reserved by me')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ArrowRight');
  await expect(serial(3, 'Reserved by another player')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(serial(3, 'Reserved by another player')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ArrowRight');
  await expect(serial(4, 'Sold')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(serial(4, 'Sold')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ArrowDown');
  await expect(serial(8, 'Free')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(serial(8, 'Free')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(serial(8, 'Free')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(serial(6, 'Free')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(serial(10, 'Free')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(serial(9, 'Free')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(serial(5, 'Free')).toBeFocused();
  await expect(page.getByText('Selected serials 8', { exact: true })).toBeVisible();

  for (const invalidStock of [`${offerId}-pooled`, 'unknown-stock']) {
    const response = await page.request.get(`/api/stocks/${invalidStock}/serials`);
    expect(response.status()).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  }

  const otherContext = await browser.newContext({ baseURL });
  try {
    const otherPage = await otherContext.newPage();
    await signIn(otherPage, 'player2@dropvault.test');
    const secondResponse = await openSerials(otherPage, stockId);
    expect(secondResponse.status()).toBe(200);
    expect(await secondResponse.json()).toEqual(expectedSerials('reserved_by_other', 'reserved_by_me'));
    const otherGrid = otherPage.getByRole('grid', { name: 'Serial numbers' });
    await expect(otherGrid.getByRole('button', { name: '2 Reserved by another player' })).toBeVisible();
    await expect(otherGrid.getByRole('button', { name: '3 Reserved by me' })).toBeVisible();
    await expect(otherGrid.getByRole('button', { name: '4 Sold' })).toBeVisible();
  } finally {
    await otherContext.close();
  }
});

test('INV-07 refresh releases expired serials and removes newly occupied selections', async ({ database, page, serverClock }) => {
  await signIn(page, 'player1@dropvault.test');
  expect((await openSerials(page, stockId)).status()).toBe(200);
  const grid = page.getByRole('grid', { name: 'Serial numbers' });
  const one = grid.getByRole('button', { name: '1 Free', exact: true });
  const five = grid.getByRole('button', { name: '5 Free', exact: true });
  await one.click();
  await five.click();
  await expect(page.getByText('Selected serials 1, 5', { exact: true })).toBeVisible();

  serverClock.set(new Date(expiry.getTime() - 1));
  const before = await refreshSerials(page, serialPath);
  expect(await before.json()).toEqual(expectedSerials('reserved_by_me', 'reserved_by_other'));
  await expect(page.getByText('Selected serials 1, 5', { exact: true })).toBeVisible();

  await insertHold(database, 'inv07-new-hold', 'demo-player-2', 5, 'active', '2026-12-08T10:10:00Z');
  serverClock.set(expiry);
  const atDeadline = await refreshSerials(page, serialPath);
  const expected = expectedSerials('free', 'free');
  expected.serials[4].state = 'reserved_by_other';
  expect(await atDeadline.json()).toEqual(expected);
  await expect(grid.getByRole('button', { name: '4 Sold' })).toBeVisible();
  await expect(grid.getByRole('button', { name: '5 Reserved by another player' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByText('Selected serials 1', { exact: true })).toBeVisible();
  await expect(one).toHaveAttribute('aria-pressed', 'true');

  const released = grid.getByRole('button', { name: '2 Free', exact: true });
  await released.focus();
  await page.keyboard.press('Enter');
  await expect(released).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Selected serials 1, 2', { exact: true })).toBeVisible();
});

test('INV-07 updates the selected card count when its last held serial expires', async ({ database, page, serverClock }) => {
  const singleId = 'inv07-single-card';
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ($1, $2, 'numbered', 1)
  `, [singleId, offerId]);
  await database.query('INSERT INTO stock_serials (stock_id, serial_number) VALUES ($1, 1)', [singleId]);
  await database.query(`
    INSERT INTO reservations (id, buyer_id, status, created_at, expires_at, total_minor)
    VALUES ('inv07-single-hold', 'demo-player-2', 'active', '2026-12-08T09:59:00Z', $1, 299)
  `, [expiry]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, unit_price_minor)
    VALUES ('inv07-single-hold', $1, 'numbered', 299)
  `, [singleId]);
  await database.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ('inv07-single-hold', $1, 1)
  `, [singleId]);
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerId}`);

  const card = cardFor(page, singleId);
  const available = cardAvailability(page, singleId);
  const otherAvailable = cardAvailability(page, stockId);
  await expect(available).toHaveText('0');
  await expect(otherAvailable).toHaveText('7');
  const path = `/api/stocks/${singleId}/serials`;
  const [initial] = await Promise.all([
    waitForSerials(page, path),
    card.getByRole('button', { name: 'Choose serials' }).click(),
  ]);
  expect(await initial.json()).toEqual({ stockId: singleId, serials: [{ serialNumber: 1, state: 'reserved_by_other' }] });
  await expect(available).toHaveText('0');

  serverClock.set(expiry);
  const updated = await refreshSerials(page, path);
  expect(await updated.json()).toEqual({ stockId: singleId, serials: [{ serialNumber: 1, state: 'free' }] });
  const released = page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true });
  await expect(released).toBeVisible();
  await released.click();
  await expect(released).toHaveAttribute('aria-pressed', 'true');
  await expect(available).toHaveText('1');
  await expect(otherAvailable).toHaveText('7');
});

test('INV-07 updates the selected card count when serials first load', async ({ database, page }) => {
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerId}`);
  await expect(cardAvailability(page, stockId)).toHaveText('7');
  await insertHold(database, 'inv07-before-open', 'demo-player-2', 1, 'active', '2026-12-08T10:10:00Z');

  const [response] = await Promise.all([
    waitForSerials(page, serialPath),
    cardFor(page, stockId).getByRole('button', { name: 'Choose serials' }).click(),
  ]);
  const body: { serials: { state: string }[] } = await response.json();
  expect(body.serials.filter(serial => serial.state === 'free')).toHaveLength(6);
  await expect(cardAvailability(page, stockId)).toHaveText('6');
  await expect(cardAvailability(page, `${offerId}-pooled`)).toHaveText('50');
});

test('INV-02 ignores a late serial response after switching numbered cards', async ({ database, page }) => {
  await page.addInitScript(() => {
    const surface = globalThis as unknown as {
      EventSource: new (url: string | URL, init?: { withCredentials?: boolean }) => {
        addEventListener: (type: string, handler: () => void) => void;
      };
      initialStockSnapshot: boolean;
    };
    const NativeEventSource = surface.EventSource;
    surface.initialStockSnapshot = false;
    surface.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, init?: { withCredentials?: boolean }) {
        super(url, init);
        this.addEventListener('stock.snapshot', () => { surface.initialStockSnapshot = true; });
      }
    };
  });
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('inv02-second-card', $1, 'numbered', 3)
  `, [offerId]);
  await database.query(`
    INSERT INTO stock_serials (stock_id, serial_number)
    SELECT 'inv02-second-card', generate_series(1, 3)
  `);
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerId}`);
  await expect(cardAvailability(page, stockId)).toHaveText('7');
  await expect(cardAvailability(page, 'inv02-second-card')).toHaveText('3');
  await expect.poll(() => page.evaluate(() => (
    globalThis as unknown as { initialStockSnapshot: boolean }
  ).initialStockSnapshot)).toBe(true);
  await insertHold(database, 'inv02-after-list', 'demo-player-2', 1, 'active', '2026-12-08T10:10:00Z');

  const responseReady = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(url => url.pathname === serialPath, async route => {
    const response = await route.fetch();
    const body: { serials: { state: string }[] } = await response.json();
    responseReady.resolve(body.serials.filter(serial => serial.state === 'free').length);
    await release.promise;
    try {
      await route.fulfill({ response });
    } catch (error) {
      if (page.isClosed()) throw error;
    } finally {
      delivered.resolve();
    }
  });

  try {
    await cardFor(page, stockId).getByRole('button', { name: 'Choose serials' }).click();
    expect(await responseReady.promise).toBe(6);
    await expect(page.getByRole('status')).toHaveText('Loading serial numbers…');
    const secondPath = '/api/stocks/inv02-second-card/serials';
    const [second] = await Promise.all([
      waitForSerials(page, secondPath),
      cardFor(page, 'inv02-second-card').getByRole('button', { name: 'Choose serials' }).click(),
    ]);
    expect(second.status()).toBe(200);
    expect(await second.json()).toEqual({ stockId: 'inv02-second-card', serials: [1, 2, 3].map(serialNumber => ({ serialNumber, state: 'free' })) });
    await expect(page.getByRole('grid', { name: 'Serial numbers' }).getByRole('gridcell')).toHaveCount(3);
  } finally {
    release.resolve();
  }

  await delivered.promise;
  await expect(page.getByText('Numbered stock inv02-second-card', { exact: true })).toBeVisible();
  await expect(page.getByRole('grid', { name: 'Serial numbers' }).getByRole('gridcell')).toHaveCount(3);
  await expect(cardAvailability(page, stockId)).toHaveText('7');
  await expect(cardAvailability(page, 'inv02-second-card')).toHaveText('3');
});

test('INV-07 keeps the latest state when a previous Refresh finishes late', async ({ database, page }) => {
  await signIn(page, 'player1@dropvault.test');
  await openSerials(page, stockId);
  await expect(cardAvailability(page, stockId)).toHaveText('7');
  const grid = page.getByRole('grid', { name: 'Serial numbers' });
  await grid.getByRole('button', { name: '1 Free', exact: true }).click();
  await expect(page.getByText('Selected serials 1', { exact: true })).toBeVisible();

  const responseReady = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(url => url.pathname === serialPath, async route => {
    const response = await route.fetch();
    responseReady.resolve();
    await release.promise;
    try {
      await route.fulfill({ response });
    } catch (error) {
      if (page.isClosed()) throw error;
    } finally {
      delivered.resolve();
    }
  }, { times: 1 });

  try {
    await page.getByRole('button', { name: 'Refresh' }).click();
    await responseReady.promise;
    await insertHold(database, 'inv07-later-refresh', 'demo-player-2', 1, 'active', '2026-12-08T10:10:00Z');
    const newest = await refreshSerials(page, serialPath);
    expect(await newest.json()).toMatchObject({
      stockId,
      serials: expect.arrayContaining([{ serialNumber: 1, state: 'reserved_by_other' }]),
    });
    await expect(grid.getByRole('button', { name: '1 Reserved by another player' })).toBeVisible();
    await expect(page.getByText('Selected serials None', { exact: true })).toBeVisible();
    await expect(cardAvailability(page, stockId)).toHaveText('6');
    await expect(cardAvailability(page, `${offerId}-pooled`)).toHaveText('50');
  } finally {
    release.resolve();
  }

  await delivered.promise;
  await expect(grid.getByRole('button', { name: '1 Reserved by another player' })).toBeVisible();
  await expect(page.getByText('Selected serials None', { exact: true })).toBeVisible();
  await expect(cardAvailability(page, stockId)).toHaveText('6');
  await expect(cardAvailability(page, `${offerId}-pooled`)).toHaveText('50');
});

test('INV-02 keeps the grid usable on a narrow screen and handles an empty card', async ({ database, page }) => {
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('inv02-empty-card', $1, 'numbered', 1)
  `, [offerId]);
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page, 'player1@dropvault.test');
  await openSerials(page, stockId);

  const grid = page.getByRole('grid', { name: 'Serial numbers' });
  const bounds = await grid.boundingBox();
  expect(bounds).not.toBeNull();
  for (const button of await grid.getByRole('button').all()) {
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(bounds!.x);
    expect(box!.x + box!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
  }
  for (const [number, label] of [[2, 'Reserved by me'], [3, 'Reserved by another player']] as const) {
    const button = grid.getByRole('button', { name: `${number} ${label}`, exact: true });
    const measurement = await button.getByText(label, { exact: true }).evaluate((element, status) => {
      const bounds = element.closest('button')!.getBoundingClientRect();
      const text = element.firstChild;
      if (!text) return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, fragments: [], words: [] };

      const range = element.ownerDocument.createRange();
      range.selectNodeContents(text);
      const rects = range.getClientRects();
      const words = Array.from(status.matchAll(/\S+/g), match => {
        const word = element.ownerDocument.createRange();
        const start = match.index ?? 0;
        word.setStart(text, start);
        word.setEnd(text, start + match[0].length);
        return { text: match[0], lines: word.getClientRects().length };
      });
      return {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom,
        fragments: Array.from({ length: rects.length }, (_, index) => ({
          left: rects[index].left, right: rects[index].right, top: rects[index].top, bottom: rects[index].bottom,
        })),
        words,
      };
    }, label);
    expect(measurement.fragments.length).toBeGreaterThan(0);
    for (const fragment of measurement.fragments) {
      expect(fragment.left).toBeGreaterThanOrEqual(measurement.left - 0.5);
      expect(fragment.right).toBeLessThanOrEqual(measurement.right + 0.5);
      expect(fragment.top).toBeGreaterThanOrEqual(measurement.top - 0.5);
      expect(fragment.bottom).toBeLessThanOrEqual(measurement.bottom + 0.5);
    }
    for (const word of measurement.words) {
      expect(word.lines, `The word "${word.text}" should fit on one line.`).toBe(1);
    }
  }
  const last = grid.getByRole('button', { name: '10 Free', exact: true });
  await last.focus();
  await page.keyboard.press('ArrowUp');
  await expect(grid.getByRole('button', { name: '6 Free', exact: true })).toBeFocused();

  const [response] = await Promise.all([
    waitForSerials(page, '/api/stocks/inv02-empty-card/serials'),
    cardFor(page, 'inv02-empty-card').getByRole('button', { name: 'Choose serials' }).click(),
  ]);
  expect(await response.json()).toEqual({ stockId: 'inv02-empty-card', serials: [] });
  await expect(page.getByText('No serial numbers are available.')).toBeVisible();
  await expect(page.getByRole('grid', { name: 'Serial numbers' })).toHaveCount(0);
  await expect(cardAvailability(page, 'inv02-empty-card')).toHaveText('0');
});

test('INV-02 returns to sign in when the player session expires before opening serials', async ({ page, serverClock }) => {
  await signIn(page, 'player1@dropvault.test');
  const [stream] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `/api/offers/${offerId}/stock-events`),
    page.goto(`/offers/${offerId}`),
  ]);
  expect(stream.status()).toBe(200);
  const open = cardFor(page, stockId).getByRole('button', { name: 'Choose serials' });
  await expect(open).toBeVisible();
  serverClock.set(new Date(serverClock.now().getTime() + 24 * 60 * 60_000));

  const [response] = await Promise.all([waitForSerials(page, serialPath), open.click()]);
  expect(response.status()).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('INV-02 restores the session if another tab changes the player role', async ({ page }) => {
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerId}`);
  const open = cardFor(page, stockId).getByRole('button', { name: 'Choose serials' });
  await expect(open).toBeVisible();
  const admin = await page.request.post('/api/session', {
    data: { email: 'admin@dropvault.test', password: demoPassword },
  });
  expect(admin.status()).toBe(200);

  const [response] = await Promise.all([waitForSerials(page, serialPath), open.click()]);
  expect(response.status()).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
});

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(demoPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}

function cardFor(page: Page, id: string): Locator {
  return page.getByRole('list', { name: 'Stock cards' }).getByRole('listitem').filter({ hasText: id });
}

function cardAvailability(page: Page, id: string): Locator {
  return cardFor(page, id).getByText('Available', { exact: true }).locator('..').locator('dd');
}

async function openSerials(page: Page, id: string) {
  await page.goto(`/offers/${offerId}`);
  const [response] = await Promise.all([
    waitForSerials(page, `/api/stocks/${id}/serials`),
    cardFor(page, id).getByRole('button', { name: 'Choose serials' }).click(),
  ]);
  await expect(page.getByRole('grid', { name: 'Serial numbers' })).toBeVisible();
  return response;
}

function waitForSerials(page: Page, path: string) {
  return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'GET');
}

async function refreshSerials(page: Page, path: string) {
  const [response] = await Promise.all([waitForSerials(page, path), page.getByRole('button', { name: 'Refresh' }).click()]);
  expect(response.status()).toBe(200);
  return response;
}

function expectedSerials(mine: string, other: string) {
  return {
    stockId,
    serials: Array.from({ length: 10 }, (_, index) => ({
      serialNumber: index + 1,
      state: index === 1 ? mine : index === 2 ? other : index === 3 ? 'sold' : 'free',
    })),
  };
}

async function seedSerialStates(database: Pool) {
  await applyMigrations(database, { seedDemo: true });
  await insertHold(database, 'inv02-mine', 'demo-player-1', 2, 'active', expiry.toISOString(), 'demo-player-2');
  await insertHold(database, 'inv02-other', 'demo-player-2', 3, 'active', expiry.toISOString());
  await insertHold(database, 'inv02-sold', 'demo-player-2', 4, 'confirmed', '2026-12-08T09:59:30Z');
  await database.query(`
    INSERT INTO checkouts (id, reservation_id, buyer_id, status)
    VALUES ('inv02-checkout', 'inv02-sold', 'demo-player-2', 'confirmed');
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
    VALUES ('inv02-order', 'inv02-sold', 'inv02-checkout', 'demo-player-2', '2026-12-08T09:59:10Z');
  `);
}

async function insertHold(database: Pool, id: string, buyer: string, serialNumber: number, status: string, expiresAt: string, recipient?: string) {
  await database.query(`
    INSERT INTO reservations (id, buyer_id, recipient_id, status, created_at, expires_at, total_minor)
    VALUES ($1, $2, $3, $4, '2026-12-08T09:59:00Z', $5, 299)
  `, [id, buyer, recipient ?? null, status, expiresAt]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, unit_price_minor)
    VALUES ($1, $2, 'numbered', 299)
  `, [id, stockId]);
  await database.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ($1, $2, $3)
  `, [id, stockId, serialNumber]);
}
