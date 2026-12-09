import type { Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

for (const offset of [-30_000, 30_000]) {
  test(`CAT-04 uses server time when the browser wall clock differs by ${offset / 1_000} seconds`, async ({ database, page, serverClock }) => {
    await applyMigrations(database, { seedDemo: true });
    const { rows } = await database.query<{ opensMs: string }>(`
      SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
      FROM offers WHERE id = 'demo-offer-001'
    `);
    const opens = Number(rows[0].opensMs);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    await page.clock.install({ time: new Date(initial + offset) });
    await page.clock.pauseAt(new Date(initial + offset));
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    const initialResult = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
    await page.getByRole('button', { name: 'Sign in' }).click();
    expect((await initialResult).headers()['x-dropvault-server-time']).toBe(new Date(initial).toISOString());
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
    await expect(row.getByText('Upcoming', { exact: true })).toBeVisible();
    await expect(row.getByText('Opens in 00:00:10', { exact: true })).toBeVisible();

    await page.getByLabel('Search offers').fill('Ember Keep');
    const filtered = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === 'Ember Keep');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    expect((await filtered).status()).toBe(200);
    expect((await filtered).headers()['x-dropvault-server-time']).toBe(new Date(initial).toISOString());
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
    await page.getByLabel('Search offers').fill('unapplied draft');
    serverClock.set(new Date(opens));
    await page.clock.runFor(10_000);
    await expect(row.getByText('Live', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
  });
}

test('CAT-04 ignores wall-clock jumps and restores server time on reload', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  await signIn(page);
  const row = starterRow(page);
  await expect(row.getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
  let reads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/offers') reads += 1; });
  await page.clock.setSystemTime(new Date(initial - 3_600_000));
  await page.clock.runFor(3_000);
  await expect(row.getByText('Opens in 00:00:17', { exact: true })).toBeVisible();
  await page.clock.setSystemTime(new Date(initial + 3_600_000));
  await page.clock.runFor(3_000);
  await expect(row.getByText('Opens in 00:00:14', { exact: true })).toBeVisible();
  expect(reads).toBe(0);

  serverClock.set(new Date(initial + 6_000));
  await page.reload();
  await expect(row.getByText('Opens in 00:00:14', { exact: true })).toBeVisible();
  serverClock.set(new Date(opens));
  await page.clock.runFor(14_000);
  await expect(row.getByText('Live', { exact: true })).toBeVisible();
});

test('CAT-04 includes time spent waiting for the response headers', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    expect(response.headers()['x-dropvault-server-time']).toBe(new Date(initial).toISOString());
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await signIn(page);
    await arrived.promise;
    await page.clock.runFor(7_000);
    release.resolve();
    await expect(starterRow(page).getByText('Opens in 00:00:13', { exact: true })).toBeVisible();
  } finally { release.resolve(); }
});

test('CAT-04 includes time spent reading a delayed response body', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial + 30_000);
  await page.addInitScript(() => {
    const surface = globalThis as unknown as {
      fetch: (...args: unknown[]) => Promise<{ json: () => Promise<unknown> }>;
      bodyStarted: boolean;
      releaseBody: () => void;
    };
    const original = surface.fetch.bind(globalThis);
    surface.bodyStarted = false;
    surface.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0] === '/api/offers') {
        const read = response.json.bind(response);
        response.json = async () => {
          const value = await read();
          surface.bodyStarted = true;
          await new Promise<void>(resolve => { surface.releaseBody = resolve; });
          return value;
        };
      }
      return response;
    };
  });
  await signIn(page);
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { bodyStarted: boolean }).bodyStarted)).toBe(true);
  await page.clock.runFor(7_000);
  await page.evaluate(() => (globalThis as unknown as { releaseBody: () => void }).releaseBody());
  await expect(starterRow(page).getByText('Opens in 00:00:13', { exact: true })).toBeVisible();
});

for (const missing of [true, false]) {
  test(`CAT-04 keeps the server anchor if a later header is ${missing ? 'missing' : 'invalid'}`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 20_000;
    serverClock.set(new Date(initial));
    await freeze(page, initial - 30_000);
    await signIn(page);
    await expect(starterRow(page).getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
    await page.clock.setSystemTime(new Date(initial + 3_600_000));
    await page.clock.runFor(3_000);
    await page.route(url => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Ember Keep', async route => {
      const response = await route.fetch();
      const headers = response.headers();
      if (missing) delete headers['x-dropvault-server-time'];
      else headers['x-dropvault-server-time'] = 'not-a-date';
      await route.fulfill({ response, headers });
    }, { times: 1 });
    await page.getByLabel('Search offers').fill('Ember Keep');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
    await expect(starterRow(page).getByText('Opens in 00:00:17', { exact: true })).toBeVisible();
    await page.clock.runFor(2_000);
    await expect(starterRow(page).getByText('Opens in 00:00:15', { exact: true })).toBeVisible();
  });
}

test('CAT-04 falls back to local time when the first response has no server header', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial);
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers['x-dropvault-server-time'];
    await route.fulfill({ response, headers });
  }, { times: 1 });
  await signIn(page);
  await expect(starterRow(page).getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
  await page.clock.runFor(3_000);
  await expect(starterRow(page).getByText('Opens in 00:00:17', { exact: true })).toBeVisible();
});

test('CAT-04 accepts a UTC offset in the server-time header', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    const headers = response.headers();
    expect(headers['x-dropvault-server-time']).toBe(new Date(initial).toISOString());
    headers['x-dropvault-server-time'] = headers['x-dropvault-server-time'].replace(/Z$/, '+00:00');
    await route.fulfill({ response, headers });
  }, { times: 1 });
  await signIn(page);
  await expect(starterRow(page).getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
});

test('CAT-04 ignores an uncancellable old response and its stale server sample', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  await page.addInitScript(() => {
    const surface = globalThis as unknown as {
      fetch: (...args: unknown[]) => Promise<{ json: () => Promise<unknown> }>;
      keepOldOfferAlive: boolean;
      oldAborts: number;
      oldReads: number;
    };
    const original = surface.fetch.bind(globalThis);
    surface.keepOldOfferAlive = false;
    surface.oldAborts = 0;
    surface.oldReads = 0;
    surface.fetch = async (...args) => {
      const old = typeof args[0] === 'string' && args[0].includes('q=Frostwatch') && surface.keepOldOfferAlive;
      if (old) {
        surface.keepOldOfferAlive = false;
        const options = args[1] as { signal: { addEventListener: (type: string, callback: () => void) => void } };
        options.signal.addEventListener('abort', () => { surface.oldAborts += 1; });
        args[1] = { ...options, signal: undefined };
      }
      const response = await original(...args);
      if (old) {
        const read = response.json.bind(response);
        response.json = async () => {
          const value = await read();
          surface.oldReads += 1;
          return value;
        };
      }
      return response;
    };
  });
  await signIn(page);
  await expect(starterRow(page).getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Frostwatch', async route => {
    const response = await route.fetch();
    expect(response.headers()['x-dropvault-server-time']).toBe(new Date(initial - 10_000).toISOString());
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.evaluate(() => { (globalThis as unknown as { keepOldOfferAlive: boolean }).keepOldOfferAlive = true; });
    serverClock.set(new Date(initial - 10_000));
    await page.getByLabel('Search offers').fill('Frostwatch');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await arrived.promise;
    await page.clock.runFor(3_000);
    serverClock.set(new Date(initial + 3_000));
    await page.getByLabel('Search offers').fill('Ember Keep');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(starterRow(page).getByText('Opens in 00:00:17', { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as { oldAborts: number }).oldAborts)).toBe(1);
    release.resolve();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as { oldReads: number }).oldReads)).toBe(1);
    await expect(starterRow(page).getByText('Opens in 00:00:17', { exact: true })).toBeVisible();
    await page.clock.runFor(2_000);
    await expect(starterRow(page).getByText('Opens in 00:00:15', { exact: true })).toBeVisible();
  } finally { release.resolve(); }
});

test('CAT-04 resynchronizes after monotonic time regresses during an in-flight read', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 20_000;
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  await signIn(page);
  await expect(starterRow(page).getByText('Opens in 00:00:20', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const surface = globalThis as unknown as {
      performance: { now: () => number };
      shiftMonotonic: (amount: number) => void;
    };
    const original = surface.performance.now.bind(surface.performance);
    let adjustment = 0;
    Object.defineProperty(surface.performance, 'now', { configurable: true, value: () => original() + adjustment });
    surface.shiftMonotonic = amount => { adjustment += amount; };
  });
  await page.clock.runFor(5_000);
  await expect(starterRow(page).getByText('Opens in 00:00:15', { exact: true })).toBeVisible();
  serverClock.set(new Date(initial + 5_000));
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Ember Keep', async route => {
    const response = await route.fetch();
    expect(response.headers()['x-dropvault-server-time']).toBe(new Date(initial + 5_000).toISOString());
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  }, { times: 1 });
  try {
    await page.getByLabel('Search offers').fill('Ember Keep');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await arrived.promise;
    await page.clock.runFor(4_000);
    await page.evaluate(() => (globalThis as unknown as { shiftMonotonic: (amount: number) => void }).shiftMonotonic(-2_000));
    await page.clock.runFor(1_000);
    serverClock.set(new Date(initial + 10_000));
    const resynced = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers'
      && new URL(response.url()).searchParams.get('q') === 'Ember Keep'
      && response.headers()['x-dropvault-server-time'] === new Date(initial + 10_000).toISOString());
    release.resolve();
    await delivered.promise;
    await page.clock.runFor(1);
    expect((await resynced).status()).toBe(200);
    await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  } finally { release.resolve(); }
});

for (const filteredSampleValid of [true, false]) {
  test(`CAT-04 uses the ${filteredSampleValid ? 'newest' : 'valid baseline'} sample for a two-request refresh`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    await freeze(page, initial);
    await signIn(page);
    await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
    await page.getByLabel('Search offers').fill('Ember Keep');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);

    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(url => url.pathname === '/api/offers' && url.search === '', async route => {
      const response = await route.fetch();
      expect(response.headers()['x-dropvault-server-time']).toBe(new Date(opens + 2_000).toISOString());
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    if (!filteredSampleValid) {
      await page.route(url => url.pathname === '/api/offers' && url.searchParams.get('q') === 'Ember Keep', async route => {
        const response = await route.fetch();
        const headers = { ...response.headers(), 'x-dropvault-server-time': 'invalid' };
        await route.fulfill({ response, headers });
      }, { times: 1 });
    }
    try {
      serverClock.set(new Date(opens + 2_000));
      await page.clock.runFor(10_000);
      await arrived.promise;
      serverClock.set(new Date(opens + 4_000));
      const filtered = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === 'Ember Keep');
      release.resolve();
      expect((await filtered).status()).toBe(200);
      const second = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Scout Skin', exact: true }) });
      await expect(second.getByText(filteredSampleValid ? 'Opens in 00:01:56' : 'Opens in 00:01:58', { exact: true })).toBeVisible();
    } finally { release.resolve(); }
  });
}

test('CAT-04 accepts a canonical extended-year server sample', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const initial = Date.parse('+010000-01-01T00:00:00.000Z');
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('extended-clock', 'demo-arena', 'Extended clock fixture', 'bundle', 500, 1,
      '10000-01-01 00:00:10+00', '10000-01-01 01:00:00+00');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('extended-clock-stock', 'extended-clock', 'pooled', 1)
  `);
  serverClock.set(new Date(initial));
  await freeze(page, initial - 30_000);
  const initialResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/offers');
  await signIn(page);
  expect((await initialResponse).headers()['x-dropvault-server-time']).toBe('+010000-01-01T00:00:00.000Z');
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Extended clock fixture', exact: true }) });
  await expect(row.getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  serverClock.set(new Date(initial + 10_000));
  await page.clock.runFor(10_000);
  await expect(row.getByText('Live', { exact: true })).toBeVisible();
});

async function seededOpening(database: Pool): Promise<number> {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  return Number(rows[0].opensMs);
}

async function freeze(page: Page, time: number) {
  await page.clock.install({ time: new Date(time) });
  await page.clock.pauseAt(new Date(time));
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

function starterRow(page: Page) {
  return page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
}
