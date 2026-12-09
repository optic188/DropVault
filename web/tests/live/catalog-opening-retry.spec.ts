import type { Page } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

for (const outboundDelay of [0, 2_000]) {
  test(`CAT-04 corrects an early Upcoming response with ${outboundDelay}ms outbound delay`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    const browserInitial = initial + (outboundDelay ? 30_000 : -30_000);
    await page.clock.install({ time: new Date(browserInitial) });
    await page.clock.pauseAt(new Date(browserInitial));
    const initialArrived = Promise.withResolvers<void>();
    const initialRelease = Promise.withResolvers<void>();
    if (outboundDelay) {
      await page.route(url => url.pathname === '/api/offers' && url.search === '', async route => {
        initialArrived.resolve();
        await initialRelease.promise;
        const response = await route.fetch();
        expect(response.headers()['x-dropvault-server-time']).toBe(new Date(initial + outboundDelay).toISOString());
        await route.fulfill({ response });
      }, { times: 1 });
    }
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const first = starterRow(page);
    if (outboundDelay) {
      try {
        await initialArrived.promise;
        await page.clock.runFor(outboundDelay);
        serverClock.set(new Date(initial + outboundDelay));
      } finally { initialRelease.resolve(); }
      await expect(first.getByText('Opens in 00:00:06', { exact: true })).toBeVisible();
    } else {
      await expect(first.getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
      await page.getByLabel('Search offers').fill('Ember Keep');
      await page.getByRole('button', { name: 'Apply filters' }).click();
      await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
    }
    await page.getByLabel('Search offers').fill('unapplied draft');

    await database.query("UPDATE offers SET name = 'Ember Keep Retry Marker' WHERE id = 'demo-offer-003'");
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const remaining = outboundDelay ? 2_002 : 10;
    const sampleAt = opens - remaining;
    await page.route(url => url.pathname === '/api/offers' && url.search === '', async route => {
      received.resolve();
      await release.promise;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      expect(response.headers()['x-dropvault-server-time']).toBe(new Date(sampleAt).toISOString());
      const body = await response.json() as { offers: { id: string; state: string }[] };
      expect(body.offers.find(offer => offer.id === 'demo-offer-001')?.state).toBe('upcoming');
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      serverClock.set(new Date(sampleAt));
      await page.clock.runFor(outboundDelay ? 6_000 : 10_000);
      await received.promise;
      release.resolve();
      await expect(page.getByRole('link', { name: 'Ember Keep Retry Marker' })).toBeVisible();
      await expect(first.getByText('Upcoming', { exact: true })).toBeVisible();
      await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
      serverClock.set(new Date(opens));
      await page.clock.runFor(remaining + 100);
      await expect(first.getByText('Live', { exact: true })).toBeVisible();
      await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
      if (!outboundDelay) {
        const { rows } = await database.query<{ opensMs: string }>(`
          SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
          FROM offers WHERE id = 'demo-offer-002'
        `);
        const secondOpening = Number(rows[0].opensMs);
        expect(secondOpening - opens).toBe(120_000);
        await database.query("UPDATE offers SET name = 'Ember Keep Second Retry Marker' WHERE id = 'demo-offer-003'");
        serverClock.set(new Date(secondOpening - 10));
        await page.clock.runFor(120_000);
        await expect(page.getByRole('link', { name: 'Ember Keep Second Retry Marker' })).toBeVisible();
        const second = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Scout Skin', exact: true }) });
        await expect(second.getByText('Upcoming', { exact: true })).toBeVisible();
        serverClock.set(new Date(secondOpening));
        await page.clock.runFor(110);
        await expect(second.getByText('Live', { exact: true })).toBeVisible();
        await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
      }
    } finally { release.resolve(); }
  });
}

for (const missingHeader of [false, true]) {
  test(`CAT-04 avoids retry storms after a slow read with ${missingHeader ? 'no' : 'a'} server header`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    await page.clock.install({ time: new Date(initial) });
    await page.clock.pauseAt(new Date(initial));
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
    await database.query("UPDATE offers SET name = 'Frozen Retry Marker One' WHERE id = 'demo-offer-003'");
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    await page.route(url => url.pathname === '/api/offers', async route => {
      reads += 1;
      const response = await route.fetch();
      expect(response.headers()['x-dropvault-server-time']).toBe(new Date(opens - 10).toISOString());
      if (reads === 1) {
        arrived.resolve();
        await release.promise;
      }
      const headers = response.headers();
      if (missingHeader) delete headers['x-dropvault-server-time'];
      await route.fulfill({ response, headers });
    });
    try {
      serverClock.set(new Date(opens - 10));
      await page.clock.runFor(10_000);
      await arrived.promise;
      await page.clock.runFor(20_000);
      expect(reads).toBe(1);
      release.resolve();
      await expect(page.getByRole('link', { name: 'Frozen Retry Marker One' })).toBeVisible();
      await expect(starterRow(page).getByText('Upcoming', { exact: true })).toBeVisible();
      await database.query("UPDATE offers SET name = 'Frozen Retry Marker Two' WHERE id = 'demo-offer-003'");
      const delay = missingHeader ? 5_000 : 20;
      await page.clock.runFor(delay - 1);
      expect(reads).toBe(1);
      await page.clock.runFor(1);
      await expect(page.getByRole('link', { name: 'Frozen Retry Marker Two' })).toBeVisible();
      expect(reads).toBe(2);
      await database.query("UPDATE offers SET name = 'Frozen Retry Marker Three' WHERE id = 'demo-offer-003'");
      await page.clock.runFor(4_999);
      expect(reads).toBe(2);
      await page.clock.runFor(1);
      await expect(page.getByRole('link', { name: 'Frozen Retry Marker Three' })).toBeVisible();
      expect(reads).toBe(3);
      await expect(starterRow(page).getByText('Upcoming', { exact: true })).toBeVisible();
    } finally { release.resolve(); }
  });
}

test('CAT-04 preserves the correction after an ordinary five-second retry', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  const initial = opens - 10_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  let reads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/offers') reads += 1; });
  await database.query("UPDATE offers SET name = 'Regular Retry Marker One' WHERE id = 'demo-offer-003'");
  serverClock.set(new Date(opens - 6_000));
  await page.clock.runFor(10_000);
  await expect(page.getByRole('link', { name: 'Regular Retry Marker One' })).toBeVisible();
  expect(reads).toBe(1);
  await database.query("UPDATE offers SET name = 'Regular Retry Marker Two' WHERE id = 'demo-offer-003'");
  serverClock.set(new Date(opens - 10));
  await page.clock.runFor(4_999);
  expect(reads).toBe(1);
  await page.clock.runFor(1);
  await expect(page.getByRole('link', { name: 'Regular Retry Marker Two' })).toBeVisible();
  expect(reads).toBe(2);
  serverClock.set(new Date(opens));
  await page.clock.runFor(20);
  await expect(starterRow(page).getByText('Live', { exact: true })).toBeVisible();
  expect(reads).toBe(3);
});

test('CAT-04 keeps an independent correction for openings 30 milliseconds apart', async ({ database, page, serverClock }) => {
  const opens = await seededOpening(database);
  await database.query(`UPDATE offers SET drop_opens_at = (SELECT drop_opens_at FROM offers WHERE id = 'demo-offer-001')
    + interval '30 milliseconds' WHERE id = 'demo-offer-002'`);
  const initial = opens - 10_000;
  serverClock.set(new Date(initial));
  await page.clock.install({ time: new Date(initial) });
  await page.clock.pauseAt(new Date(initial));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
  await database.query("UPDATE offers SET name = 'Close Retry Marker One' WHERE id = 'demo-offer-003'");
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/offers', async route => {
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    serverClock.set(new Date(opens - 10));
    await page.clock.runFor(10_000);
    await arrived.promise;
    await page.clock.runFor(30);
    release.resolve();
    await expect(page.getByRole('link', { name: 'Close Retry Marker One' })).toBeVisible();
    await database.query("UPDATE offers SET name = 'Close Retry Marker Two' WHERE id = 'demo-offer-003'");
    await page.clock.runFor(10);
    await expect(page.getByRole('link', { name: 'Close Retry Marker Two' })).toBeVisible();
    await database.query("UPDATE offers SET name = 'Close Retry Marker Three' WHERE id = 'demo-offer-003'");
    await page.clock.runFor(10);
    await expect(page.getByRole('link', { name: 'Close Retry Marker Three' })).toBeVisible();
    serverClock.set(new Date(opens + 30));
    await page.clock.runFor(30);
    const second = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Scout Skin', exact: true }) });
    await expect(second.getByText('Live', { exact: true })).toBeVisible();
  } finally { release.resolve(); }
});

for (const [baselineHeader, filteredHeader, includesOpening, expectedFast] of [
  [true, false, true, true],
  [false, true, true, true],
  [false, false, true, false],
  [true, false, false, true],
] as const) {
  test(`CAT-04 uses only a matching fresh sample: baseline=${baselineHeader}, filtered=${filteredHeader}, included=${includesOpening}`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    await page.clock.install({ time: new Date(initial) });
    await page.clock.pauseAt(new Date(initial));
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
    const filter = includesOpening ? 'Ember Keep' : 'Frostwatch';
    const markerId = includesOpening ? 'demo-offer-003' : 'demo-offer-013';
    await page.getByLabel('Search offers').fill(filter);
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
    await page.getByLabel('Search offers').fill('unapplied draft');
    await database.query('UPDATE offers SET name = $1 WHERE id = $2', [`${filter} Sample Marker One`, markerId]);

    let baselines = 0;
    let filtered = 0;
    const baselineStates: string[] = [];
    await page.route(url => url.pathname === '/api/offers', async route => {
      const url = new URL(route.request().url());
      const baseline = url.search === '';
      if (baseline) baselines += 1;
      else filtered += 1;
      const response = await route.fetch();
      if (baseline) {
        const body = await response.json() as { offers: { id: string; state: string }[] };
        baselineStates.push(body.offers.find(offer => offer.id === 'demo-offer-001')?.state ?? 'missing');
      }
      const headers = response.headers();
      if (baseline ? !baselineHeader : !filteredHeader) delete headers['x-dropvault-server-time'];
      await route.fulfill({ response, headers });
    });
    serverClock.set(new Date(opens - 10));
    await page.clock.runFor(10_000);
    await expect(page.getByRole('link', { name: `${filter} Sample Marker One` })).toBeVisible();
    expect([baselines, filtered]).toEqual([1, 1]);
    expect(baselineStates).toEqual(['upcoming']);
    await database.query('UPDATE offers SET name = $1 WHERE id = $2', [`${filter} Sample Marker Two`, markerId]);
    serverClock.set(new Date(opens));
    await page.clock.runFor(19);
    expect(baselines).toBe(1);
    await page.clock.runFor(1);
    if (!expectedFast) {
      expect(baselines).toBe(1);
      await page.clock.runFor(4_980);
    }
    await expect(page.getByRole('link', { name: `${filter} Sample Marker Two` })).toBeVisible();
    expect([baselines, filtered]).toEqual([2, 2]);
    expect(baselineStates).toEqual(['upcoming', 'live']);
    if (includesOpening) await expect(starterRow(page).getByText('Live', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
  });
}

for (const includesOpening of [true, false]) {
  test(`CAT-04 corrects after an opening read is cancelled by a filter including=${includesOpening}`, async ({ database, page, serverClock }) => {
    const opens = await seededOpening(database);
    const initial = opens - 10_000;
    serverClock.set(new Date(initial));
    await page.clock.install({ time: new Date(initial) });
    await page.clock.pauseAt(new Date(initial));
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(starterRow(page).getByText('Opens in 00:00:10', { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const surface = globalThis as unknown as {
        fetch: (...args: unknown[]) => Promise<{ json: () => Promise<unknown> }>;
        oldAborts: number;
        oldReads: number;
      };
      const original = surface.fetch.bind(globalThis);
      let keep = true;
      surface.oldAborts = 0;
      surface.oldReads = 0;
      surface.fetch = async (...args) => {
        const old = args[0] === '/api/offers' && keep;
        if (old) {
          keep = false;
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
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let newBaselines = 0;
    let liveBaselines = 0;
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.pathname !== '/api/offers' || url.search) return;
      if (response.headers()['x-dropvault-server-time'] === new Date(opens - 10).toISOString()) newBaselines += 1;
      if (response.headers()['x-dropvault-server-time'] === new Date(opens).toISOString()) liveBaselines += 1;
    });
    await page.route(url => url.pathname === '/api/offers' && url.search === '', async route => {
      const response = await route.fetch();
      expect(response.headers()['x-dropvault-server-time']).toBe(new Date(opens - 1_000).toISOString());
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      serverClock.set(new Date(opens - 1_000));
      await page.clock.runFor(10_000);
      await arrived.promise;
      serverClock.set(new Date(opens - 10));
      const filter = includesOpening ? 'Ember Keep' : 'Frostwatch';
      const markerId = includesOpening ? 'demo-offer-003' : 'demo-offer-013';
      await page.getByLabel('Search offers').fill(filter);
      await page.getByRole('button', { name: 'Apply filters' }).click();
      await expect(page.getByRole('table', { name: 'Offers' }).getByRole('rowheader')).toHaveCount(10);
      await expect.poll(() => newBaselines).toBe(1);
      await page.getByLabel('Search offers').fill('unapplied draft');
      await expect.poll(() => page.evaluate(() => (globalThis as unknown as { oldAborts: number }).oldAborts)).toBe(1);
      release.resolve();
      await expect.poll(() => page.evaluate(() => (globalThis as unknown as { oldReads: number }).oldReads)).toBe(1);
      await database.query('UPDATE offers SET name = $1 WHERE id = $2', [`${filter} Cancelled Retry Marker`, markerId]);
      serverClock.set(new Date(opens));
      await page.clock.runFor(120);
      await expect(page.getByRole('link', { name: `${filter} Cancelled Retry Marker` })).toBeVisible();
      expect(liveBaselines).toBe(1);
      if (includesOpening) await expect(starterRow(page).getByText('Live', { exact: true })).toBeVisible();
      await expect(page.getByLabel('Search offers')).toHaveValue('unapplied draft');
    } finally { release.resolve(); }
  });
}

async function seededOpening(database: Pool): Promise<number> {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ opensMs: string }>(`
    SELECT ceil(extract(epoch FROM drop_opens_at) * 1000)::bigint::text AS "opensMs"
    FROM offers WHERE id = 'demo-offer-001'
  `);
  return Number(rows[0].opensMs);
}

function starterRow(page: Page) {
  return page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Ember Keep Starter Credits', exact: true }) });
}
