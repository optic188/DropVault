import type { APIRequestContext, Page, Route } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { confirmReservationPayment } from '../../../tests/fixtures.ts';
import { expect, test } from './payment-fixtures.ts';

const adminEmail = 'admin@dropvault.test';
const player1Email = 'player1@dropvault.test';
const player2Email = 'player2@dropvault.test';
const password = 'DropVault-Demo!';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('focus-race-offer', 'demo-arena', 'Focus race offer', 'skin', 1250, 10,
      '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('focus-race-stock', 'focus-race-offer', 'pooled', 5)
  `);
});

test('ADM-04 ignores an old admin session after a newer player check', async ({ apiURL, page, playwright, providerURL, serverClock }) => {
  await createPaidOrder(playwright, apiURL, providerURL);
  await observeSessionReads(page);
  await freezeClock(page, serverClock.now());
  await signIn(page, adminEmail);
  const orders = page.getByRole('region', { name: 'Orders' });
  await expect(orders.getByRole('article')).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Offer list' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Create offer' })).toBeVisible();
  const reads = await sessionReads(page);
  let backgroundReads = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/admin/offers') backgroundReads += 1;
  });
  const checks = await holdTwoSessionResponses(page);
  try {
    await keepNextSessionRequestAlive(page);
    await focus(page);
    expect(await checks.captured[0].promise).toEqual({ status: 200, body: { userId: 'demo-admin', role: 'admin' } });
    await expect(orders).toBeHidden();
    await watchForReveal(page, 'section[aria-label="Orders"]');
    await signInRequest(page.request, player1Email);
    const denied = await page.request.get('/api/admin/orders');
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    await focus(page);
    expect(await waitForSecondCheck(checks.captured[1].promise)).toEqual({ status: 200, body: { userId: 'demo-player-1', role: 'player' } });
    await expect.poll(() => sessionAborts(page)).toBe(1);
    checks.release[0].resolve();
    expect(await checks.delivered[0].promise).toBe(true);
    await expect.poll(() => sessionReads(page)).toBe(reads + 1);
    await page.waitForTimeout(100);
    await expect(page.getByText('Checking your session…')).toBeVisible();
    await expect(orders).toBeHidden();
    expect(await wasRevealed(page)).toBe(false);
    expect(backgroundReads).toBe(0);
    checks.release[1].resolve();
    await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    await expect(orders).toHaveCount(0);
  } finally { await checks.dispose(); }
});

test('ADM-04 ignores an old unauthenticated result and keeps the same admin draft', async ({ page, serverClock }) => {
  await observeSessionReads(page);
  await freezeClock(page, serverClock.now());
  await signIn(page, adminEmail);
  const offer = page.getByRole('button', { name: 'Ember Keep Starter Credits', exact: true });
  await offer.click();
  const stocks = page.getByRole('region', { name: 'Stock cards for Ember Keep Starter Credits' });
  await expect(stocks.getByRole('table')).toBeVisible();
  await page.getByLabel('Offer name').fill('Unsubmitted name');
  await stocks.getByLabel('Quantity').fill('7');
  const reads = await sessionReads(page);
  expect((await page.request.delete('/api/session')).status()).toBe(204);
  const checks = await holdTwoSessionResponses(page);
  try {
    await keepNextSessionRequestAlive(page);
    await focus(page);
    const old = await checks.captured[0].promise;
    expect(old.status).toBe(401);
    expect(old.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    await expect(offer).toBeHidden();
    await watchForReveal(page, 'main');
    await signInRequest(page.request, adminEmail);
    await focus(page);
    expect(await waitForSecondCheck(checks.captured[1].promise)).toEqual({ status: 200, body: { userId: 'demo-admin', role: 'admin' } });
    await expect.poll(() => sessionAborts(page)).toBe(1);
    checks.release[0].resolve();
    expect(await checks.delivered[0].promise).toBe(true);
    await expect.poll(() => sessionReads(page)).toBe(reads + 1);
    await page.waitForTimeout(100);
    await expect(page.getByText('Checking your session…')).toBeVisible();
    await expect(offer).toBeHidden();
    expect(await wasRevealed(page)).toBe(false);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toHaveCount(0);
    checks.release[1].resolve();
    await expect(offer).toBeVisible();
    await expect(offer).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByLabel('Offer name')).toHaveValue('Unsubmitted name');
    await expect(stocks.getByLabel('Quantity')).toHaveValue('7');
  } finally { await checks.dispose(); }
});

for (const [label, path] of [['purchases', '/purchases'], ['gift claim', '/gifts/claim#token=focus-race-token']] as const) {
  test(`PLY-02 GFT-06 ignores an old player session on ${label}`, async ({ page, serverClock }) => {
    await observeSessionReads(page);
    await freezeClock(page, serverClock.now());
    await signIn(page, player1Email);
    await page.goto(path);
    if (label === 'purchases') {
      await expect(page.getByText('No purchases yet.')).toBeVisible();
      await expect(page.getByText('No gift links yet.')).toBeVisible();
    } else await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
    const reads = await sessionReads(page);
    const protectedPage = page.getByRole('heading', { name: label === 'purchases' ? 'My purchases' : 'Claim gift' });
    let claims = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/gifts/claim' && request.method() === 'POST') claims += 1; });
    const checks = await holdTwoSessionResponses(page);
    try {
      await keepNextSessionRequestAlive(page);
      await focus(page);
      expect(await checks.captured[0].promise).toEqual({ status: 200, body: { userId: 'demo-player-1', role: 'player' } });
      await expect(protectedPage).toBeHidden();
      await watchForReveal(page, 'main');
      await signInRequest(page.request, player2Email);
      await focus(page);
      expect(await waitForSecondCheck(checks.captured[1].promise)).toEqual({ status: 200, body: { userId: 'demo-player-2', role: 'player' } });
      await expect.poll(() => sessionAborts(page)).toBe(1);
      checks.release[0].resolve();
      expect(await checks.delivered[0].promise).toBe(true);
      await expect.poll(() => sessionReads(page)).toBe(reads + 1);
      await page.waitForTimeout(100);
      await expect(page.getByText('Checking your session…')).toBeVisible();
      await expect(protectedPage).toBeHidden();
      expect(await wasRevealed(page)).toBe(false);
      checks.release[1].resolve();
      await expect(protectedPage).toBeVisible();
      const current = await page.request.get('/api/session');
      expect(await current.json()).toEqual({ userId: 'demo-player-2', role: 'player' });
      if (label === 'gift claim') {
        await expect(page).toHaveURL(/\/gifts\/claim#token=focus-race-token$/);
        await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
        expect(claims).toBe(0);
      }
    } finally { await checks.dispose(); }
  });
}

async function createPaidOrder(playwright: typeof import('playwright-core'), apiURL: string, providerURL: string) {
  const player = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signInRequest(player, player1Email);
    const reservation = await player.post('/api/reservations', { data: { items: [
      { stockId: 'focus-race-stock', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(reservation.status()).toBe(201);
    const { reservationId } = await reservation.json() as { reservationId: string };
    await confirmReservationPayment(player, providerURL, reservationId);
  } finally { await player.dispose(); }
}

async function signInRequest(request: APIRequestContext, email: string) {
  const response = await request.post('/api/session', { data: { email, password } });
  expect(response.status()).toBe(200);
}

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: email === adminEmail ? 'Back office' : 'Storefront' })).toBeVisible();
}

async function freezeClock(page: Page, instant: Date) {
  await page.clock.install({ time: instant });
  await page.clock.pauseAt(new Date(instant.getTime() + 1_000));
}

async function focus(page: Page) {
  await page.evaluate(() => {
    const surface = globalThis as unknown as { Event: new (type: string) => unknown; dispatchEvent: (event: unknown) => boolean };
    surface.dispatchEvent(new surface.Event('focus'));
  });
}

async function observeSessionReads(page: Page) {
  await page.addInitScript(() => {
    const surface = globalThis as unknown as {
      fetch: (...args: unknown[]) => Promise<{ json: () => Promise<unknown> }>;
      sessionJsonReads: number;
      keepNextSessionAlive: boolean;
      sessionAborts: number;
    };
    const originalFetch = surface.fetch.bind(globalThis);
    surface.sessionJsonReads = 0;
    surface.keepNextSessionAlive = false;
    surface.sessionAborts = 0;
    surface.fetch = async (...args) => {
      const options = args[1] as { method?: string; signal?: { addEventListener: (type: string, callback: () => void) => void } } | undefined;
      if (args[0] === '/api/session' && options?.method === 'GET' && surface.keepNextSessionAlive) {
        surface.keepNextSessionAlive = false;
        if (!options.signal) throw new Error('Session request did not have an abort signal.');
        options.signal.addEventListener('abort', () => { surface.sessionAborts += 1; });
        // Simulate a response that has already escaped cancellation; keep its actual API response intact.
        args[1] = { ...options, signal: undefined };
      }
      const response = await originalFetch(...args);
      if (args[0] === '/api/session') {
        const read = response.json.bind(response);
        response.json = async () => {
          const value = await read();
          surface.sessionJsonReads += 1;
          return value;
        };
      }
      return response;
    };
  });
}

async function keepNextSessionRequestAlive(page: Page) {
  await page.evaluate(() => {
    const surface = globalThis as unknown as { keepNextSessionAlive: boolean; sessionAborts: number };
    surface.keepNextSessionAlive = true;
    surface.sessionAborts = 0;
  });
}

async function sessionAborts(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as { sessionAborts: number }).sessionAborts);
}

async function sessionReads(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as { sessionJsonReads: number }).sessionJsonReads);
}

async function watchForReveal(page: Page, selector: string) {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    const wrapper = node?.closest('div[hidden]');
    if (!node || !wrapper) throw new Error('Protected content was not hidden.');
    globalThis.sessionGuardRevealed = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => record.attributeName === 'hidden' && record.oldValue !== null)
        || (node.isConnected && node.getClientRects().length > 0)) globalThis.sessionGuardRevealed = true;
    });
    observer.observe(wrapper, { attributes: true, attributeOldValue: true, attributeFilter: ['hidden'] });
  })()`);
}

async function wasRevealed(page: Page): Promise<boolean> {
  return page.evaluate(() => (globalThis as unknown as { sessionGuardRevealed: boolean }).sessionGuardRevealed);
}

async function waitForSecondCheck(promise: Promise<{ status: number; body: unknown }>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Second focus did not start a fresh session check.')), 3_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function holdTwoSessionResponses(page: Page) {
  const captured = [Promise.withResolvers<{ status: number; body: unknown }>(), Promise.withResolvers<{ status: number; body: unknown }>()];
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const delivered = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
  let count = 0;
  const matcher = (url: URL) => url.pathname === '/api/session';
  const handler = async (route: Route) => {
    const index = count++;
    if (index >= 2) { await route.continue(); return; }
    let success = false;
    try {
      const response = await route.fetch();
      captured[index].resolve({ status: response.status(), body: await response.json() });
      await release[index].promise;
      await route.fulfill({ response });
      success = true;
    } catch (error) {
      captured[index].reject(error);
    } finally { delivered[index].resolve(success); }
  };
  await page.route(matcher, handler);
  return { captured, release, delivered, async dispose() {
    release.forEach(gate => gate.resolve());
    await page.unroute(matcher, handler);
  } };
}
