import type { Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const offerId = 'reserve-ui-offer';
const pooledId = 'reserve-ui-pooled';
const numberedId = 'reserve-ui-numbered';
const secondNumberedId = 'reserve-ui-second';
const anyNumberedId = 'reserve-ui-any';

test.beforeEach(async ({ database }) => {
  await seedReservationOffer(database);
});

test('RES-04 reserves a pooled quantity and selections from multiple numbered cards together', async ({ database, page, serverClock }) => {
  await page.clock.install({ time: serverClock.now() });
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('2');
  await card(page, numberedId).getByRole('button', { name: 'Choose serials' }).click();
  await page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true }).click();
  await page.getByLabel(`Choose any available for ${secondNumberedId}`).check();
  await card(page, secondNumberedId).getByRole('button', { name: 'Choose serials' }).click();
  await page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '2 Free', exact: true }).click();
  await expect(page.getByLabel(`Choose any available for ${secondNumberedId}`)).not.toBeChecked();
  await card(page, numberedId).getByRole('button', { name: 'Choose serials' }).click();
  await expect(page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await card(page, secondNumberedId).getByRole('button', { name: 'Choose serials' }).click();
  await expect(page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '2 Free', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await card(page, anyNumberedId).getByRole('button', { name: 'Choose serials' }).click();
  await page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true }).click();
  await page.getByLabel(`Choose any available for ${anyNumberedId}`).check();
  await expect(page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true }))
    .toHaveAttribute('aria-pressed', 'false');
  await page.getByLabel('Recipient player ID (optional)').fill('demo-player-2');
  const [response] = await Promise.all([
    page.waitForResponse(result => new URL(result.url()).pathname === '/api/reservations' && result.request().method() === 'POST'),
    page.getByRole('button', { name: 'Reserve' }).click(),
  ]);
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({ recipientId: 'demo-player-2', items: expect.arrayContaining([
    { stockId: pooledId, selection: { mode: 'pooled', quantity: 2 } },
    { stockId: numberedId, selection: { mode: 'serials', serials: [1] } },
    { stockId: secondNumberedId, selection: { mode: 'serials', serials: [2] } },
    { stockId: anyNumberedId, selection: { mode: 'any_available' } },
  ]) });
  expect(response.request().postDataJSON().items).toHaveLength(4);
  const { reservationId } = await response.json();
  await expect(page).toHaveURL(url => url.pathname === `/checkout/${encodeURIComponent(reservationId)}`);
  const saved = await page.request.get(`/api/reservations/${reservationId}`);
  expect(saved.status()).toBe(200);
  const reservation = await saved.json();
  expect(reservation).toMatchObject({ reservationId, status: 'active', totalMinor: 2500, items: expect.arrayContaining([
    { stockId: pooledId, stockType: 'pooled', quantity: 2, unitPriceMinor: 500 },
    { stockId: numberedId, stockType: 'numbered', serials: [1], unitPriceMinor: 500 },
    { stockId: secondNumberedId, stockType: 'numbered', serials: [2], unitPriceMinor: 500 },
    { stockId: anyNumberedId, stockType: 'numbered', serials: [expect.any(Number)], unitPriceMinor: 500 },
  ]) });
  expect(reservation.items).toHaveLength(4);
  expect((await database.query('SELECT buyer_id, recipient_id FROM reservations WHERE id = $1', [reservationId])).rows)
    .toEqual([{ buyer_id: 'demo-player-1', recipient_id: 'demo-player-2' }]);
});

test('RES-01 RES-02 restores the original deadline and reads expiry at the boundary', async ({ page, serverClock }) => {
  const now = serverClock.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1_000));
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('2');
  const [created] = await Promise.all([
    waitForReservation(page, 'POST'),
    page.getByRole('button', { name: 'Reserve' }).click(),
  ]);
  expect(created.status()).toBe(201);
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
  expect(expiresAt).toBe(new Date(now.getTime() + 7 * 60_000).toISOString());
  await expect(page).toHaveURL(url => url.pathname === `/checkout/${reservationId}`);
  await expect(page.getByText('Status: active')).toBeVisible();
  await expect(page.getByText('Time remaining: 07:00')).toBeVisible();
  await expect(page.locator('time')).toHaveText(expiresAt);
  await expect(page.getByText('Total (minor units): 1000')).toBeVisible();

  const [restored] = await Promise.all([
    waitForReservation(page, 'GET', reservationId),
    page.reload(),
  ]);
  expect(restored.status()).toBe(200);
  expect(await restored.json()).toMatchObject({ reservationId, status: 'active', expiresAt, totalMinor: 1000 });
  await expect(page.locator('time')).toHaveText(expiresAt);

  serverClock.set(new Date(Date.parse(expiresAt) - 1_000));
  const beforeDeadlineRead = waitForReservation(page, 'GET', reservationId);
  await page.clock.fastForward(418_000);
  await expect(page.getByText('Time remaining: 00:01')).toBeVisible();
  expect(await (await beforeDeadlineRead).json()).toMatchObject({ reservationId, status: 'active', expiresAt });
  serverClock.set(new Date(expiresAt));
  const expiryRead = waitForReservation(page, 'GET', reservationId);
  await page.clock.fastForward(1_000);
  await page.clock.runFor(1);
  const expired = await expiryRead;
  expect(await expired.json()).toMatchObject({ reservationId, status: 'expired', expiresAt });
  await expect(page.getByText('Status: expired')).toBeVisible();
  await expect(page.getByText(/Time remaining:/)).toHaveCount(0);

  const [direct] = await Promise.all([
    waitForReservation(page, 'GET', reservationId),
    page.goto(`/checkout/${reservationId}`),
  ]);
  expect(await direct.json()).toMatchObject({ reservationId, status: 'expired', expiresAt });
  await expect(page.getByText('Status: expired')).toBeVisible();
});

for (const offset of [-8, 8]) {
  test(`RES-01 uses the API clock when the browser is ${offset} minutes from the server`, async ({ page, serverClock }) => {
    const serverStart = serverClock.now().getTime();
    const browserStart = serverStart + offset * 60_000;
    await page.clock.install({ time: new Date(browserStart) });
    await page.clock.pauseAt(new Date(browserStart + 1_000));
    await signIn(page);
    await page.goto(`/offers/${offerId}`);
    await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
    const [created] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
    expect(created.status()).toBe(201);
    const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
    await expect(page.getByText('Status: active')).toBeVisible();
    await expect(page.getByText('Time remaining: 07:00')).toBeVisible({ timeout: 2_000 });
    await expect(page.locator('time')).toHaveText(expiresAt);

    serverClock.set(new Date(serverStart + 4_000));
    await page.clock.runFor(4_000);
    await expect(page.getByText('Time remaining: 06:56')).toBeVisible();

    serverClock.set(new Date(expiresAt));
    const expired = waitForReservation(page, 'GET', reservationId);
    await page.clock.runFor(1_001);
    expect(await (await expired).json()).toMatchObject({ status: 'expired', expiresAt });
    await expect(page.getByText('Status: expired')).toBeVisible();
  });
}

test('RES-02 keeps a confirmed reservation confirmed after its deadline', async ({ database, page, serverClock }) => {
  const now = serverClock.now();
  await page.clock.install({ time: now });
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
  const [created] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
  await expect(page.getByText('Status: active')).toBeVisible();
  await database.query("UPDATE reservations SET status = 'confirmed' WHERE id = $1", [reservationId]);
  await database.query(`
    INSERT INTO checkouts (id, reservation_id, buyer_id, status) VALUES ('res-ui-checkout', $1, 'demo-player-1', 'confirmed');
  `, [reservationId]);
  await database.query(`
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
    VALUES ('res-ui-order', $1, 'res-ui-checkout', 'demo-player-1', $2)
  `, [reservationId, now]);
  serverClock.set(new Date(Date.parse(expiresAt) + 1_000));
  const [confirmed] = await Promise.all([waitForReservation(page, 'GET', reservationId), page.reload()]);
  expect(await confirmed.json()).toMatchObject({ reservationId, status: 'confirmed', expiresAt });
  await expect(page.getByText('Status: confirmed')).toBeVisible();
  await expect(page.getByText(/Time remaining:/)).toHaveCount(0);
});

test('RES-02 keeps the server status when the browser clock reaches the deadline early', async ({ database, page, serverClock }) => {
  const now = serverClock.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1_000));
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
  const [created] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  const { reservationId }: { reservationId: string } = await created.json();
  await expect(page.getByText('Status: active')).toBeVisible();

  let reads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/reservations/${reservationId}`) reads += 1;
  });
  const firstRead = waitForReservation(page, 'GET', reservationId);
  await page.clock.fastForward(419_000);
  await page.clock.runFor(1);
  expect(await (await firstRead).json()).toMatchObject({ status: 'active' });
  await expect(page.getByText('Status: active')).toBeVisible();
  await expect(page.getByText('Time remaining: 07:00')).toBeVisible();
  await page.clock.runFor(4_000);
  expect(reads).toBe(1);

  await database.query("UPDATE reservations SET status = 'confirmed' WHERE id = $1", [reservationId]);
  await database.query("INSERT INTO checkouts (id, reservation_id, buyer_id, status) VALUES ('skew-checkout', $1, 'demo-player-1', 'confirmed')", [reservationId]);
  await database.query("INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at) VALUES ('skew-order', $1, 'skew-checkout', 'demo-player-1', $2)", [reservationId, now]);
  const secondRead = waitForReservation(page, 'GET', reservationId);
  await page.clock.runFor(1_000);
  expect(await (await secondRead).json()).toMatchObject({ status: 'confirmed' });
  await expect(page.getByText('Status: confirmed')).toBeVisible();
  await page.clock.runFor(10_000);
  expect(reads).toBe(2);
});

test('RES-02 reads the expired status when the browser clock is behind the server', async ({ page, serverClock }) => {
  const now = serverClock.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1_000));
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
  const [created] = await Promise.all([
    waitForReservation(page, 'POST'),
    page.getByRole('button', { name: 'Reserve' }).click(),
  ]);
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
  await expect(page.getByText('Status: active')).toBeVisible();

  let reads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/reservations/${reservationId}`) reads += 1;
  });
  serverClock.set(new Date(expiresAt));
  await page.clock.runFor(5_001);
  await expect.poll(() => reads, { timeout: 2_000 }).toBeGreaterThan(0);
  await expect(page.getByText('Status: expired')).toBeVisible();
});

test('RES-02 waits for a slow deadline read before polling again', async ({ page, serverClock }) => {
  const now = serverClock.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1_000));
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
  const [created] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
  await expect(page.getByText('Status: active')).toBeVisible();
  serverClock.set(new Date(expiresAt));

  const responseReady = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/reservations/${reservationId}`) reads += 1;
  });
  await page.route(url => url.pathname === `/api/reservations/${reservationId}`, async route => {
    const response = await route.fetch();
    responseReady.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });

  try {
    await page.clock.fastForward(419_000);
    await page.clock.runFor(1);
    await responseReady.promise;
    await page.clock.runFor(6_000);
    expect(reads).toBe(1);
  } finally {
    release.resolve();
  }
  await expect(page.getByText('Status: expired')).toBeVisible();
});

test.describe('RES-01 configured reservation lifetime', () => {
  test.use({ reservationTtlSeconds: 60 });

  test('preserves the configured deadline after checkout reload', async ({ page, serverClock }) => {
    const now = serverClock.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 1_000));
    await signIn(page);
    await page.goto(`/offers/${offerId}`);
    await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
    const [created] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
    const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await created.json();
    expect(expiresAt).toBe(new Date(now.getTime() + 60_000).toISOString());
    await expect(page.getByText('Time remaining: 01:00')).toBeVisible();
    const [restored] = await Promise.all([waitForReservation(page, 'GET', reservationId), page.reload()]);
    expect(await restored.json()).toMatchObject({ reservationId, expiresAt, status: 'active' });
    await expect(page.locator('time')).toHaveText(expiresAt);
  });
});

test('RES-05 protects direct checkout and gives the same result for unknown and foreign reservations', async ({ database, page, serverClock }) => {
  const now = serverClock.now();
  await database.query(`
    INSERT INTO reservations (id, buyer_id, created_at, expires_at, total_minor)
    VALUES ('foreign-reservation', 'demo-player-2', $1, $2, 0)
  `, [now, new Date(now.getTime() + 60_000)]);
  let reservationReads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/reservations/')) reservationReads += 1;
  });

  await page.goto('/checkout/foreign-reservation');
  await expect(page).toHaveURL(/\/login$/);
  expect(reservationReads).toBe(0);
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  const [foreign] = await Promise.all([
    waitForReservation(page, 'GET', 'foreign-reservation'), page.goto('/checkout/foreign-reservation'),
  ]);
  expect(foreign.status()).toBe(404);
  const error = await foreign.json();
  expect(error).toMatchObject({ error: { code: 'NOT_FOUND' } });
  await expect(page.getByRole('alert')).toHaveText('Reservation not found.');
  const [unknown] = await Promise.all([
    waitForReservation(page, 'GET', 'unknown-reservation'), page.goto('/checkout/unknown-reservation'),
  ]);
  expect(unknown.status()).toBe(404);
  expect(await unknown.json()).toEqual(error);
  await expect(page.getByRole('alert')).toHaveText('Reservation not found.');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Email').fill('admin@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  const previousReads = reservationReads;
  await page.goto('/checkout/foreign-reservation');
  await expect(page).toHaveURL(/\/admin$/);
  expect(reservationReads).toBe(previousReads);
});

test('INV-06 refreshes a hidden selected card after another player takes a serial', async ({ apiURL, database, page, playwright }) => {
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('2');
  await card(page, numberedId).getByRole('button', { name: 'Choose serials' }).click();
  let grid = page.getByRole('grid', { name: 'Serial numbers' });
  await grid.getByRole('button', { name: '1 Free', exact: true }).click();
  await grid.getByRole('button', { name: '2 Free', exact: true }).click();
  await card(page, secondNumberedId).getByRole('button', { name: 'Choose serials' }).click();
  grid = page.getByRole('grid', { name: 'Serial numbers' });
  await grid.getByRole('button', { name: '2 Free', exact: true }).click();

  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    expect((await other.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    const hold = await other.post('/api/reservations', { data: {
      items: [{ stockId: numberedId, selection: { mode: 'serials', serials: [1] } }],
    } });
    expect(hold.status()).toBe(201);
  } finally {
    await other.dispose();
  }

  const [rejected] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toMatchObject({ error: { code: 'STOCK_UNAVAILABLE' } });
  await expect(page.getByRole('alert')).toContainText('no longer available');
  await expect(card(page, numberedId).getByText('Card selection: 2')).toBeVisible();
  await expect(card(page, secondNumberedId).getByText('Card selection: 2')).toBeVisible();
  await expect(card(page, numberedId).getByText('Available', { exact: true }).locator('..').locator('dd')).toHaveText('3');
  await expect(card(page, pooledId).getByText('Available', { exact: true }).locator('..').locator('dd')).toHaveText('6');
  await card(page, numberedId).getByRole('button', { name: 'Choose serials' }).click();
  grid = page.getByRole('grid', { name: 'Serial numbers' });
  await expect(grid.getByRole('button', { name: '1 Reserved by another player' })).toBeVisible();
  await expect(grid.getByRole('button', { name: '2 Free', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect((await database.query("SELECT count(*)::int AS count FROM reservations WHERE buyer_id = 'demo-player-1'")).rows)
    .toEqual([{ count: 0 }]);
});

test('LIM-01 shows a separate purchase limit message', async ({ database, page }) => {
  await database.query('UPDATE offers SET per_player_limit = 1 WHERE id = $1', [offerId]);
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('2');
  const [rejected] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toMatchObject({ error: { code: 'PURCHASE_LIMIT_REACHED' } });
  await expect(page.getByRole('alert')).toHaveText('The purchase limit has been reached.');
});

test('INV-06 returns to sign in if the session expires during conflict refresh', async ({ apiURL, page, playwright, serverClock }) => {
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await card(page, numberedId).getByRole('button', { name: 'Choose serials' }).click();
  await page.getByRole('grid', { name: 'Serial numbers' }).getByRole('button', { name: '1 Free', exact: true }).click();
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    expect((await other.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    expect((await other.post('/api/reservations', { data: {
      items: [{ stockId: numberedId, selection: { mode: 'serials', serials: [1] } }],
    } })).status()).toBe(201);
  } finally {
    await other.dispose();
  }

  await page.route(url => url.pathname === `/api/offers/${offerId}/stocks`, route => {
    serverClock.set(new Date(serverClock.now().getTime() + 24 * 60 * 60_000));
    return route.continue();
  });
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === `/api/offers/${offerId}/stocks`);
  const [rejected] = await Promise.all([waitForReservation(page, 'POST'), page.getByRole('button', { name: 'Reserve' }).click()]);
  expect(rejected.status()).toBe(409);
  expect((await refresh).status()).toBe(401);
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('RES-04 sends one request while reservation creation is pending', async ({ page }) => {
  await signIn(page);
  await page.goto(`/offers/${offerId}`);
  await page.getByLabel(`Quantity for ${pooledId}`).fill('1');
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(url => url.pathname === '/api/reservations', async route => {
    requests += 1;
    received.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    const created = waitForReservation(page, 'POST');
    await page.getByRole('button', { name: 'Reserve' }).click();
    await received.promise;
    await expect(page.getByRole('button', { name: 'Reserving…' })).toBeDisabled();
    await page.locator('form').dispatchEvent('submit');
    expect(requests).toBe(1);
    release.resolve();
    expect((await created).status()).toBe(201);
    await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
  } finally {
    release.resolve();
  }
});

async function seedReservationOffer(database: Pool) {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ($1, 'demo-arena', 'Reservation fixture offer', 'bundle', 500, 10,
      '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z')
  `, [offerId]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ($2, $1, 'pooled', 6), ($3, $1, 'numbered', 4),
           ($4, $1, 'numbered', 3), ($5, $1, 'numbered', 2)
  `, [offerId, pooledId, numberedId, secondNumberedId, anyNumberedId]);
  await database.query('INSERT INTO stock_serials (stock_id, serial_number) SELECT $1, generate_series(1, 4)', [numberedId]);
  await database.query('INSERT INTO stock_serials (stock_id, serial_number) SELECT $1, generate_series(1, 3)', [secondNumberedId]);
  await database.query('INSERT INTO stock_serials (stock_id, serial_number) SELECT $1, generate_series(1, 2)', [anyNumberedId]);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}

function card(page: Page, id: string) {
  return page.getByRole('list', { name: 'Stock cards' }).getByRole('listitem').filter({ hasText: id });
}

function waitForReservation(page: Page, method: 'GET' | 'POST', reservationId?: string) {
  const path = `/api/reservations${reservationId ? `/${encodeURIComponent(reservationId)}` : ''}`;
  return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
}
