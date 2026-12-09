import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { confirmReservationPayment } from '../../../tests/fixtures.ts';
import { expect, test } from './fixtures.ts';

test('CAT-04 shows a countdown to the seeded drop opening', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  const initial = Number(rows[0].opensMs) - 10_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
  await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();
  await expect(row.getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  await page.clock.runFor(3_000);
  await expect(row.getByText('Opens in 00:00:07', { exact: true })).toBeVisible();
});

test('CAT-04 CAT-05 RUN-03 refreshes the applied state filter at each seeded opening', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ id: string; opensMs: string }>(`
    SELECT id, ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `);
  const first = Number(rows[0].opensMs);
  const second = Number(rows[1].opensMs);
  expect(second - first).toBe(120_000);
  const initial = first - 10_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true })).toBeVisible();

  await page.getByLabel('Search offers').fill('Ember Keep');
  await page.getByLabel('State', { exact: true }).selectOption('upcoming');
  const upcomingResult = page.waitForResponse(response => new URL(response.url()).searchParams.get('state') === 'upcoming');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  expect((await upcomingResult).status()).toBe(200);
  await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(3);
  const firstLink = page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true });
  const secondLink = page.getByRole('link', { name: 'Ember Keep Scout Skin', exact: true });
  await expect(firstLink).toBeVisible();
  await expect(secondLink).toBeVisible();
  await page.getByLabel('Search offers').fill('unapplied draft');


  serverClock.set(new Date(first));
  await page.clock.runFor(10_000);
  await expect(firstLink).toHaveCount(0);
  await expect(secondLink).toBeVisible();
  await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
  await expect(page.getByLabel('State', { exact: true })).toHaveValue('upcoming');

  await page.getByLabel('Search offers').fill('Ember Keep');
  await page.getByLabel('State', { exact: true }).selectOption('live');
  const liveResult = page.waitForResponse(response => new URL(response.url()).searchParams.get('state') === 'live');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  expect((await liveResult).status()).toBe(200);
  await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(7);
  await expect(firstLink).toBeVisible();
  await expect(secondLink).toHaveCount(0);
  await page.getByLabel('Search offers').fill('another unapplied draft');

  serverClock.set(new Date(second));
  await page.clock.runFor(second - first);
  await expect(secondLink).toBeVisible();
  await expect(page.getByLabel('Search offers')).toHaveValue('another unapplied draft');
  await expect(page.getByLabel('State', { exact: true })).toHaveValue('live');
});

for (const fractional of [false, true]) {
  test(`CAT-04 checks the ${fractional ? 'sub-millisecond' : 'seed'} opening at the first valid browser millisecond`, async ({ database, page, serverClock }) => {
    await applyMigrations(database, { seedDemo: true });
    if (fractional) {
      await database.query(`UPDATE offers SET drop_opens_at = date_trunc('milliseconds', drop_opens_at) + interval '456 microseconds'
        WHERE id = 'demo-offer-001'`);
    }
    const { rows } = await database.query<{ opensMs: string; subMs: string }>(`
      SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs",
             mod((extract(epoch FROM drop_opens_at) * 1000000)::bigint, 1000)::text AS "subMs"
      FROM offers WHERE id = 'demo-offer-001'
    `);
    expect(Number(rows[0].subMs)).toBe(fractional ? 456 : 0);
    const opens = Number(rows[0].opensMs);
    const initial = opens - 10_250;
    serverClock.set(new Date(initial));
    await page.clock.install({ time: new Date(initial) });
    await page.clock.pauseAt(new Date(initial));
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
    await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();

    let reads = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/offers') reads += 1; });
    serverClock.set(new Date(opens - 1));
    await page.clock.runFor(opens - initial - 1);
    expect(reads).toBe(0);
    serverClock.set(new Date(opens));
    const opened = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
    await page.clock.runFor(1);
    expect((await opened).status()).toBe(200);
    await expect(row.getByText('Live', { exact: true })).toBeVisible();
  });
}

test('CAT-04 RUN-03 Reserve follows the server window for both seeded drops', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ id: string; opensMs: string }>(`
    SELECT id, ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `);
  serverClock.set(new Date(Number(rows[0].opensMs) - 10_000));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  for (const offer of rows) {
    await page.goto(`/offers/${offer.id}`);
    await page.getByLabel(`Quantity for ${offer.id}-pooled`).fill('1');
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname === '/api/reservations'
      && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Reserve', exact: true }).click();
    expect((await rejected).status()).toBe(409);
    expect(await (await rejected).json()).toMatchObject({ error: { code: 'OFFER_NOT_LIVE' } });
    await expect(page.getByRole('alert')).toHaveText('This offer is not currently on sale.');
  }

  for (const offer of rows) {
    serverClock.set(new Date(Number(offer.opensMs)));
    await page.goto(`/offers/${offer.id}`);
    await page.getByLabel(`Quantity for ${offer.id}-pooled`).fill('1');
    const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/reservations'
      && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Reserve', exact: true }).click();
    expect((await accepted).status()).toBe(201);
    const { reservationId } = await (await accepted).json() as { reservationId: string };
    await expect(page).toHaveURL(new RegExp(`/checkout/${reservationId}$`));
    await expect(page.getByText('Status: active')).toBeVisible();
  }
});

test('CAT-05 keeps sold out and ended server states during both openings', async ({ apiURL, database, page, playwright, providerURL, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ id: string; opensMs: string }>(`
    SELECT id, ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `);
  const first = Number(rows[0].opensMs);
  const second = Number(rows[1].opensMs);
  const initial = first - 10_000;
  serverClock.set(new Date(initial));
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('countdown-sold-out', 'demo-arena', 'Ember Keep Sold Out Fixture', 'bundle', 500, 1, $1, $2),
           ('countdown-ending', 'demo-arena', 'Ember Keep Ending Fixture', 'bundle', 500, 1, $1, $3)
  `, [new Date(first - 3_600_000), new Date(first + 3_600_000), new Date(first)]);
  await database.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('countdown-sold-out-stock', 'countdown-sold-out', 'pooled', 1),
           ('countdown-ending-stock', 'countdown-ending', 'pooled', 1)
  `);
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    expect((await other.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    const hold = await other.post('/api/reservations', { data: { items: [
      { stockId: 'countdown-sold-out-stock', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(hold.status()).toBe(201);
    const { reservationId } = await hold.json() as { reservationId: string };
    await confirmReservationPayment(other, providerURL, reservationId);
  } finally {
    await other.dispose();
  }

  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const row = (name: string) => page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
  const soldOut = row('Ember Keep Sold Out Fixture');
  const ended = row('Ember Keep Founders Bundle');
  const ending = row('Ember Keep Ending Fixture');
  const firstDrop = row('Ember Keep Starter Credits');
  const secondDrop = row('Ember Keep Scout Skin');
  await expect(soldOut.getByText('Sold out', { exact: true })).toBeVisible();
  await expect(ended.getByText('Ended', { exact: true })).toBeVisible();
  await expect(ending.getByText('Live', { exact: true })).toBeVisible();
  await expect(firstDrop.getByText('Upcoming', { exact: true })).toBeVisible();
  await expect(secondDrop.getByText('Upcoming', { exact: true })).toBeVisible();

  for (const [instant, rowToOpen] of [[first, firstDrop], [second, secondDrop]] as const) {
    serverClock.set(new Date(instant));
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
    await page.clock.runFor(instant - (instant === first ? initial : first));
    const response = await refreshed;
    expect(response.status()).toBe(200);
    const body = await response.json() as { offers: { id: string; state: string }[] };
    expect(body.offers.find(offer => offer.id === 'countdown-sold-out')?.state).toBe('sold out');
    expect(body.offers.find(offer => offer.id === 'demo-offer-010')?.state).toBe('ended');
    expect(body.offers.find(offer => offer.id === 'countdown-ending')?.state).toBe('ended');
    await expect(rowToOpen.getByText('Live', { exact: true })).toBeVisible();
    await expect(soldOut.getByText('Sold out', { exact: true })).toBeVisible();
    await expect(ended.getByText('Ended', { exact: true })).toBeVisible();
    await expect(ending.getByText('Ended', { exact: true })).toBeVisible();
  }

  for (const [stockId, code] of [['countdown-sold-out-stock', 'STOCK_UNAVAILABLE'], ['countdown-ending-stock', 'OFFER_NOT_LIVE']]) {
    const rejected = await page.request.post('/api/reservations', { data: { items: [
      { stockId, selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code } });
  }
});

test('CAT-04 retries a server-clock delay without interrupting a slow read', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  const opens = Number(rows[0].opensMs);
  serverClock.set(new Date(opens - 10_000));
  await page.clock.install({ time: new Date(opens + 1_000) });
  await page.clock.pauseAt(new Date(opens + 1_000));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
  await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();

  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(url => url.pathname === '/api/offers', async route => {
    reads += 1;
    if (reads === 1) {
      const response = await route.fetch();
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await page.clock.runFor(10_000);
    await arrived.promise;
    await page.clock.runFor(20_000);
    expect(reads).toBe(1);
    const first = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
    release.resolve();
    expect((await first).status()).toBe(200);
    await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();

    // The completed read is still upcoming; one bounded retry eventually observes the server opening.
    serverClock.set(new Date(opens));
    const retried = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
    await page.clock.runFor(5_001);
    expect((await retried).status()).toBe(200);
    await expect(row.getByText('Live', { exact: true })).toBeVisible();
    expect(reads).toBeLessThanOrEqual(2);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    const afterSignOut = reads;
    await page.clock.runFor(10_000);
    expect(reads).toBe(afterSignOut);
  } finally {
    release.resolve();
  }
});

test('CAT-04 ignores an old opening response after a new filter is applied', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  const opens = Number(rows[0].opensMs);
  const initial = opens - 10_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(150);

  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers' && url.search === '', async route => {
    try {
      const response = await route.fetch();
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    } finally {
      finished.resolve();
    }
  }, { times: 1 });
  try {
    serverClock.set(new Date(opens));
    await page.clock.runFor(10_000);
    await arrived.promise;
    await page.getByLabel('Search offers').fill('Frostwatch');
    const filtered = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === 'Frostwatch');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    expect((await filtered).status()).toBe(200);
    const table = page.getByRole('table', { name: 'Offers' });
    await expect(table.getByRole('rowheader')).toHaveCount(10);
    await page.getByLabel('Search offers').fill('unapplied draft');
    release.resolve();
    await finished.promise;
    await expect(table.getByRole('rowheader')).toHaveCount(10);
    await expect(table.getByRole('link', { name: 'Frostwatch Starter Credits' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ember Keep Starter Credits' })).toHaveCount(0);
    await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
  } finally {
    release.resolve();
  }
});

test('CAT-04 bounds retries when server time trails elapsed monotonic time', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  const opens = Number(rows[0].opensMs);
  serverClock.set(new Date(opens - 10_000));
  await page.clock.install({ time: new Date(opens + 1_000) });
  await page.clock.pauseAt(new Date(opens + 1_000));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
  await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();
  await database.query("UPDATE offers SET name = 'Clock retry marker' WHERE id = 'demo-offer-003'");
  let reads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/offers') reads += 1; });
  const first = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
  await page.clock.runFor(10_000);
  expect((await first).status()).toBe(200);
  await expect(page.getByRole('link', { name: 'Clock retry marker' })).toBeVisible();
  await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();
  await page.clock.runFor(4_999);
  expect(reads).toBe(1);
  serverClock.set(new Date(opens));
  const retry = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
  await page.clock.runFor(1);
  expect((await retry).status()).toBe(200);
  await expect(row.getByText('Live', { exact: true })).toBeVisible();
  expect(reads).toBe(2);
});

test('CAT-04 uses the current time after a slow initial catalog response', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  const initial = Number(rows[0].opensMs) - 20_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await arrived.promise;
    await page.clock.runFor(10_000);
    release.resolve();
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
    await expect(row.getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  } finally {
    release.resolve();
  }
});

test('CAT-04 uses one shared timer and does not announce seconds as live updates', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  serverClock.set(new Date(Number(rows[0].opensMs) - 10_000));
  await page.addInitScript(() => {
    const state = { active: new Set<number>(), maximum: 0, enabled: false };
    const browser = globalThis as unknown as {
      countdownTimers: typeof state;
      setTimeout: (handler: ((...args: unknown[]) => void) | string, timeout?: number, ...args: unknown[]) => number;
      clearTimeout: (id?: number) => void;
    };
    browser.countdownTimers = state;
    const originalSetTimeout = browser.setTimeout.bind(browser);
    const originalClearTimeout = browser.clearTimeout.bind(browser);
    browser.setTimeout = (handler, timeout, ...args) => {
      if (state.enabled && typeof handler === 'function' && typeof timeout === 'number' && timeout > 0 && timeout <= 1_000) {
        const id = originalSetTimeout(() => {
          state.active.delete(id);
          handler(...args);
        }, timeout);
        state.active.add(id);
        state.maximum = Math.max(state.maximum, state.active.size);
        return id;
      }
      return originalSetTimeout(handler, timeout, ...args);
    };
    browser.clearTimeout = id => {
      if (id !== undefined) state.active.delete(id);
      originalClearTimeout(id);
    };
  });
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await arrived.promise;
  await page.evaluate(() => { (globalThis as unknown as { countdownTimers: { enabled: boolean } }).countdownTimers.enabled = true; });
  release.resolve();
  const countdown = page.getByText(/^Opens in /).first();
  await expect(countdown).toBeVisible();
  await expect(countdown.locator('xpath=ancestor-or-self::*[@aria-live or @role="status" or @role="alert"]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { countdownTimers: { active: Set<number> } }).countdownTimers.active.size)).toBe(1);
  expect(await page.evaluate(() => (globalThis as unknown as { countdownTimers: { maximum: number } }).countdownTimers.maximum)).toBe(1);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { countdownTimers: { active: Set<number> } }).countdownTimers.active.size)).toBe(0);
});
