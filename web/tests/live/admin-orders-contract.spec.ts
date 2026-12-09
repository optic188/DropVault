import type { Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

test('ADM-03 shows each order and its own ordered webhook history', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  await page.route('**/api/admin/orders', async route => route.fulfill({ json: { orders: [
    {
      orderId: 'order-gift', buyerId: 'demo-player-1', ownerId: 'demo-player-2',
      purchasedAt: '2026-12-08T10:00:02Z', totalMinor: 1250, paymentStatus: 'confirmed',
      items: [{ offerId: 'offer-1', offerName: 'Gift offer', stockId: 'numbered-1', stockType: 'numbered', serials: [1, 3] }],
      webhookEvents: [
        { eventId: 'gift-failed', type: 'failed', outcome: 'failed', receivedAt: '2026-12-08T10:00:01Z' },
        { eventId: 'gift-succeeded', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:02Z' },
      ],
    },
    {
      orderId: 'order-own', buyerId: 'demo-player-1', ownerId: 'demo-player-1',
      purchasedAt: '2026-12-08T10:00:00Z', totalMinor: 2500, paymentStatus: 'confirmed',
      items: [{ offerId: 'offer-1', offerName: 'Own offer', stockId: 'pooled-1', stockType: 'pooled', quantity: 2 }],
      webhookEvents: [{ eventId: 'own-succeeded', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:00Z' }],
    },
  ] } }));
  await page.goto('/admin');
  await page.getByLabel('Email').fill('admin@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const orders = page.getByRole('region', { name: 'Orders' });
  await expect(orders).toBeVisible({ timeout: 3_000 });
  const gift = orders.getByRole('article', { name: 'Order order-gift' });
  await expect(gift.getByText('Buyer: demo-player-1')).toBeVisible();
  await expect(gift.getByText('Recipient: demo-player-2')).toBeVisible();
  await expect(gift.getByText('Serials: 1, 3')).toBeVisible();
  await expect(gift.getByRole('list', { name: 'Webhook history' }).getByRole('listitem')).toContainText(['gift-failed', 'gift-succeeded']);
  await expect(gift.getByText('own-succeeded')).toHaveCount(0);
  const own = orders.getByRole('article', { name: 'Order order-own' });
  await expect(own.getByText('Quantity: 2')).toBeVisible();
  await expect(own.getByText('own-succeeded')).toBeVisible();
});

test('ADM-03 shows loading, error, retry and empty orders', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let retry = false;
  await page.route('**/api/admin/orders', async route => {
    if (!retry) {
      received.resolve();
      await release.promise;
      await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'Temporary orders error.' } } }).catch(() => {});
    } else await route.fulfill({ json: { orders: [] } });
  });
  try {
    await page.goto('/admin');
    await page.getByLabel('Email').fill('admin@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const orders = page.getByRole('region', { name: 'Orders' });
    await received.promise;
    await expect(orders.getByText('Loading orders…')).toBeVisible();
    release.resolve();
    await expect(orders.getByRole('alert')).toHaveText('Temporary orders error.');
    retry = true;
    await orders.getByRole('button', { name: 'Try again' }).click();
    await expect(orders.getByText('No orders yet.')).toBeVisible();
  } finally { release.resolve(); }
});

test('ADM-04 ignores an old orders response after sign-out and player sign-in', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route('**/api/admin/orders', async route => {
    received.resolve();
    await release.promise;
    try { await route.fulfill({ json: { orders: [{
      orderId: 'old-order', buyerId: 'private-buyer', ownerId: 'private-buyer', purchasedAt: '2026-12-08T10:00:00Z',
      totalMinor: 1250, paymentStatus: 'confirmed', items: [{ offerId: 'offer', offerName: 'Private order',
        stockId: 'card', stockType: 'pooled', quantity: 1 }], webhookEvents: [],
    }] } }); } catch { /* The old request may already be aborted. */ }
    finally { delivered.resolve(); }
  }, { times: 1 });
  try {
    await page.goto('/admin');
    await page.getByLabel('Email').fill('admin@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await received.promise;
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    release.resolve();
    await delivered.promise;
    await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    await expect(page.getByText('Private order')).toHaveCount(0);
  } finally { release.resolve(); }
});

test('ADM-04 shows access failure when the current session is still admin', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  let requests = 0;
  await page.route('**/api/admin/orders', async route => {
    requests += 1;
    await route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'Orders access denied.' } } });
  });
  await page.goto('/admin');
  await page.getByLabel('Email').fill('admin@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('region', { name: 'Orders' }).getByRole('alert')).toHaveText('Orders access denied.');
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
  expect(requests).toBeLessThanOrEqual(2);
});

test('ADM-04 hides loaded orders while checking a changed session on returning to the tab', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  await page.route('**/api/admin/orders', async route => route.fulfill({ json: { orders: [{
    orderId: 'private-order', buyerId: 'private-buyer', ownerId: 'private-buyer', purchasedAt: '2026-12-08T10:00:00Z',
    totalMinor: 1250, paymentStatus: 'confirmed', items: [{ offerId: 'offer', offerName: 'Private order',
      stockId: 'card', stockType: 'pooled', quantity: 1 }], webhookEvents: [],
  }] } }));
  await page.goto('/admin');
  await page.getByLabel('Email').fill('admin@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Private order')).toBeVisible();
  const other = await page.context().newPage();
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let mutations = 0;
  page.on('request', request => { if (request.method() !== 'GET') mutations += 1; });
  try {
    await other.goto('/');
    await other.bringToFront();
    expect((await other.request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    await page.route('**/api/session', async route => {
      received.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await page.bringToFront();
    await focusPage(page);
    await Promise.race([received.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('No session check on focus.')), 3_000))]);
    await expect(page.getByText('Private order')).toBeHidden();
    release.resolve();
    await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    await expect(page.getByText('Private order')).toHaveCount(0);
    expect(mutations).toBe(0);
  } finally { release.resolve(); await other.close(); }
});

test('ADM-04 keeps the selected offer and unsaved form fields after the same admin returns', async ({ database, page }) => {
  await applyMigrations(database, { seedDemo: true });
  await page.route('**/api/admin/orders', async route => route.fulfill({ json: { orders: [] } }));
  await page.goto('/admin');
  await page.getByLabel('Email').fill('admin@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const offer = page.getByRole('button', { name: 'Ember Keep Starter Credits', exact: true });
  await offer.click();
  const stocks = page.getByRole('region', { name: 'Stock cards for Ember Keep Starter Credits' });
  await page.getByLabel('Offer name').fill('Unsubmitted name');
  await stocks.getByLabel('Quantity').fill('7');
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let mutations = 0;
  page.on('request', request => { if (request.method() !== 'GET') mutations += 1; });
  try {
    await page.route('**/api/session', async route => {
      received.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await focusPage(page);
    await Promise.race([received.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('No session check on focus.')), 3_000))]);
    await expect(offer).toBeHidden();
    release.resolve();
    await expect(offer).toBeVisible();
    await expect(offer).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByLabel('Offer name')).toHaveValue('Unsubmitted name');
    await expect(stocks.getByLabel('Quantity')).toHaveValue('7');
    expect(mutations).toBe(0);
  } finally { release.resolve(); }
});

async function focusPage(page: Page) {
  // Headless Chromium keeps both tabs focused; dispatch focus after the tab switch.
  await page.evaluate(() => {
    const surface = globalThis as unknown as { Event: new (type: string) => unknown; dispatchEvent: (event: unknown) => boolean };
    surface.dispatchEvent(new surface.Event('focus'));
  });
}
