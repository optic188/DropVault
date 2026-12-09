import type { Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const offerId = 'demo-offer-001';
const stockId = `${offerId}-pooled`;

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`UPDATE offers SET drop_opens_at = '2026-12-08T09:00:00Z',
    drop_ends_at = '2026-12-09T10:00:00Z' WHERE id = $1`, [offerId]);
});

test('PAY-01 @payments stores the checkout and restores its API outcome after return and reload', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  expect(reservation.status()).toBe(201);
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await reservation.json();
  let posts = 0;
  let gets = 0;
  let status: 'in_progress' | 'confirmed' = 'in_progress';
  await page.route(url => url.pathname === '/api/checkouts', async route => {
    posts += 1;
    expect(route.request().headers()['idempotency-key']).toBeTruthy();
    expect(route.request().postDataJSON()).toEqual({ reservationId });
    await route.fulfill({ status: 201, json: { checkoutId: 'contract-checkout', status: 'in_progress' } });
  });
  await page.route(url => url.pathname === '/api/checkouts/contract-checkout', async route => {
    gets += 1;
    await route.fulfill({ json: {
      checkoutId: 'contract-checkout', reservationId, status,
      ...(status === 'in_progress' ? { checkoutUrl: new URL('/fake-provider', route.request().url()).href } : { orderId: 'contract-order' }),
    } });
  });
  await page.route(url => url.pathname === '/fake-provider', async route => {
    await route.fulfill({ contentType: 'text/html', body: `<a href="/checkout/${reservationId}">Succeed</a>` });
  });

  await page.goto(`/checkout/${reservationId}`);
  await expect(page.locator('time')).toHaveText(expiresAt);
  await expect(page.getByRole('button', { name: 'Continue to payment' })).toBeVisible({ timeout: 3_000 });
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(/\/fake-provider$/);
  const stored = await page.evaluate(() => JSON.stringify(sessionStorage));
  expect(stored).toContain('contract-checkout');
  status = 'confirmed';
  await page.getByRole('link', { name: 'Succeed' }).click();
  await expect(page).toHaveURL(new RegExp(`/checkout/${reservationId}$`));
  await expect(page.getByText('Payment status: confirmed')).toBeVisible();
  await expect(page.getByText('Order ID: contract-order')).toBeVisible();
  expect(posts).toBe(1);
  const previousGets = gets;
  await page.reload();
  await expect(page.getByText('Payment status: confirmed')).toBeVisible();
  await expect(page.getByText('Order ID: contract-order')).toBeVisible();
  expect(posts).toBe(1);
  expect(gets).toBeGreaterThan(previousGets);
});

test('PAY-07 @payments reuses the saved key before a response and resumes a delayed provider URL after reload', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await reservation.json();
  const firstReceived = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const keys: string[] = [];
  let urlReady = false;
  let gets = 0;
  await page.route(url => url.pathname === '/api/checkouts', async route => {
    keys.push(route.request().headers()['idempotency-key']);
    expect(route.request().postDataJSON()).toEqual({ reservationId });
    if (keys.length === 1) {
      firstReceived.resolve();
      await releaseFirst.promise;
    }
    await route.fulfill({ status: keys.length === 1 ? 201 : 200, json: { checkoutId: 'delayed-checkout', status: 'in_progress' } }).catch(() => {});
  });
  await page.route(url => url.pathname === '/api/checkouts/delayed-checkout', async route => {
    gets += 1;
    await route.fulfill({ json: {
      checkoutId: 'delayed-checkout', reservationId, status: 'in_progress',
      ...(urlReady ? { checkoutUrl: new URL('/fake-delayed-provider', route.request().url()).href } : {}),
    } });
  });
  await page.route(url => url.pathname === '/fake-delayed-provider', async route => {
    await route.fulfill({ contentType: 'text/html', body: `<a href="/checkout/${reservationId}">Return</a>` });
  });
  try {
    await page.goto(`/checkout/${reservationId}`);
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await firstReceived.promise;
    expect(keys[0]).toBeTruthy();
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain(keys[0]);
    await page.reload();
    await expect.poll(() => keys.length).toBe(2);
    expect(keys[1]).toBe(keys[0]);
    await expect(page.getByText('Waiting for the payment page…')).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain('delayed-checkout');
    const previousGets = gets;
    await page.reload();
    await expect.poll(() => gets).toBeGreaterThan(previousGets);
    expect(keys).toHaveLength(2);
    await expect(page.locator('time')).toHaveText(expiresAt);
    urlReady = true;
    await expect(page).toHaveURL(/\/fake-delayed-provider$/, { timeout: 10_000 });
    await page.getByRole('link', { name: 'Return' }).click();
    await expect(page.getByText('Payment status: in_progress')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/checkout/${reservationId}$`));
    expect(keys).toHaveLength(2);
  } finally {
    releaseFirst.resolve();
  }
});

test('PAY-05 @payments reopens a failed checkout and observes later success', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId }: { reservationId: string } = await reservation.json();
  await page.evaluate(id => sessionStorage.setItem(`dropvault.checkout.${id}`,
    JSON.stringify({ key: 'saved-key', checkoutId: 'failed-checkout', openWhenReady: false })), reservationId);
  let status: 'failed' | 'confirmed' = 'failed';
  await page.route(url => url.pathname === '/api/checkouts/failed-checkout', async route => {
    await route.fulfill({ json: {
      checkoutId: 'failed-checkout', reservationId, status,
      checkoutUrl: new URL('/fake-failed-provider', route.request().url()).href,
      ...(status === 'confirmed' ? { orderId: 'later-order' } : {}),
    } });
  });
  await page.route(url => url.pathname === '/fake-failed-provider', async route => {
    await route.fulfill({ contentType: 'text/html', body: `<a href="/checkout/${reservationId}">Return</a>` });
  });
  await page.goto(`/checkout/${reservationId}`);
  await expect(page.getByText('Payment status: failed')).toBeVisible();
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(/\/fake-failed-provider$/, { timeout: 4_000 });
  await page.getByRole('link', { name: 'Return' }).click();
  await expect(page.getByText('Payment status: failed')).toBeVisible();
  status = 'confirmed';
  await expect(page.getByText('Payment status: confirmed')).toBeVisible({ timeout: 7_000 });
  await expect(page.getByText('Order ID: later-order')).toBeVisible();
});

test('PAY-07 @payments retries a saved unfinished request after expiry and a temporary error', async ({ page, serverClock }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await reservation.json();
  await page.evaluate(id => sessionStorage.setItem(`dropvault.checkout.${id}`,
    JSON.stringify({ key: 'saved-pending-key', openWhenReady: true })), reservationId);
  const keys: string[] = [];
  await page.route(url => url.pathname === '/api/checkouts', async route => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) {
      await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'Temporary failure.' } } });
    } else {
      await route.fulfill({ status: 200, json: { checkoutId: 'expired-checkout', status: 'expired' } });
    }
  });
  await page.route(url => url.pathname === '/api/checkouts/expired-checkout', async route => {
    await route.fulfill({ json: { checkoutId: 'expired-checkout', reservationId, status: 'expired' } });
  });
  serverClock.set(new Date(expiresAt));
  await page.goto(`/checkout/${reservationId}`);
  await expect(page.getByText('Status: expired', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('INTERNAL_ERROR');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 3_000 });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Payment status: expired')).toBeVisible();
  expect(keys).toEqual(['saved-pending-key', 'saved-pending-key']);
});

test('PAY-07 @payments never creates a key when payment storage is unavailable', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId }: { reservationId: string } = await reservation.json();
  let posts = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/checkouts' && request.method() === 'POST') posts += 1; });
  await page.goto(`/checkout/${reservationId}`);
  await expect(page.getByRole('button', { name: 'Continue to payment' })).toBeVisible();
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('dropvault.checkout.')) throw new Error('Storage unavailable');
      return original.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not save payment in this tab.');
  await expect(page.getByRole('button', { name: 'Continue to payment' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  expect(posts).toBe(0);
});

test('PAY-06 @payments displays pending, failed and succeeded refunds for an expired checkout', async ({ page, serverClock }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId, expiresAt }: { reservationId: string; expiresAt: string } = await reservation.json();
  await page.evaluate(id => sessionStorage.setItem(`dropvault.checkout.${id}`,
    JSON.stringify({ key: 'refund-key', checkoutId: 'refund-checkout', openWhenReady: false })), reservationId);
  let refundStatus: 'pending' | 'failed' | 'succeeded' = 'pending';
  await page.route(url => url.pathname === '/api/checkouts/refund-checkout', async route => {
    await route.fulfill({ json: { checkoutId: 'refund-checkout', reservationId, status: 'expired', refundStatus } });
  });
  serverClock.set(new Date(expiresAt));
  await page.goto(`/checkout/${reservationId}`);
  await expect(page.getByText('Payment status: expired')).toBeVisible();
  await expect(page.getByText('Refund status: pending')).toBeVisible();
  await expect(page.getByText('Payment status: confirmed')).toHaveCount(0);
  refundStatus = 'failed';
  await expect(page.getByText('Refund status: failed')).toBeVisible({ timeout: 7_000 });
  await expect(page.getByText('Payment status: expired')).toBeVisible();
  refundStatus = 'succeeded';
  await expect(page.getByText('Refund status: succeeded')).toBeVisible({ timeout: 7_000 });
  await page.reload();
  await expect(page.getByText('Refund status: succeeded')).toBeVisible();
  await expect(page.locator('time')).toHaveText(expiresAt);
});

test('PAY-01 @payments does not restart a slow checkout read', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId }: { reservationId: string } = await reservation.json();
  await page.evaluate(id => sessionStorage.setItem(`dropvault.checkout.${id}`,
    JSON.stringify({ key: 'slow-key', checkoutId: 'slow-checkout', openWhenReady: false })), reservationId);
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(url => url.pathname === '/api/checkouts/slow-checkout', async route => {
    requests += 1;
    received.resolve();
    await release.promise;
    await route.fulfill({ json: { checkoutId: 'slow-checkout', reservationId, status: 'confirmed', orderId: 'slow-order' } }).catch(() => {});
  });
  try {
    await page.goto(`/checkout/${reservationId}`);
    await received.promise;
    await page.waitForTimeout(3_500);
    expect(requests).toBe(1);
    release.resolve();
    await expect(page.getByText('Order ID: slow-order')).toBeVisible();
  } finally { release.resolve(); }
});

test('PAY-01 @payments ignores an old checkout read after switching reservations', async ({ page }) => {
  await signIn(page);
  const first = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const second = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const firstId = (await first.json()).reservationId as string;
  const secondId = (await second.json()).reservationId as string;
  await page.evaluate(({ firstId, secondId }) => {
    sessionStorage.setItem(`dropvault.checkout.${firstId}`, JSON.stringify({ key: 'old-key', checkoutId: 'old-checkout', openWhenReady: false }));
    sessionStorage.setItem(`dropvault.checkout.${secondId}`, JSON.stringify({ key: 'new-key', checkoutId: 'new-checkout', openWhenReady: false }));
  }, { firstId, secondId });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/checkouts/old-checkout', async route => {
    received.resolve();
    await release.promise;
    try { await route.fulfill({ json: { checkoutId: 'old-checkout', reservationId: firstId, status: 'confirmed', orderId: 'old-order' } }); }
    catch { /* The old request may already have been cancelled. */ }
    finally { delivered.resolve(); }
  });
  await page.route(url => url.pathname === '/api/checkouts/new-checkout', async route => {
    await route.fulfill({ json: { checkoutId: 'new-checkout', reservationId: secondId, status: 'confirmed', orderId: 'new-order' } });
  });
  try {
    await page.goto(`/checkout/${firstId}`);
    await received.promise;
    await page.goto(`/checkout/${secondId}`);
    await expect(page.getByText('Order ID: new-order')).toBeVisible();
    release.resolve();
    await delivered.promise;
    await expect(page.getByText('Order ID: new-order')).toBeVisible();
    await expect(page.getByText('Order ID: old-order')).toHaveCount(0);
  } finally { release.resolve(); }
});

test('PAY-07 @payments ignores an old checkout creation after sign-out and a role change', async ({ page }) => {
  await signIn(page);
  const reservation = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  const { reservationId }: { reservationId: string } = await reservation.json();
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/checkouts', async route => {
    received.resolve();
    await release.promise;
    try { await route.fulfill({ status: 201, json: { checkoutId: 'old-checkout', status: 'in_progress' } }); }
    catch { /* The old request may already have been cancelled. */ }
    finally { delivered.resolve(); }
  });
  try {
    await page.goto(`/checkout/${reservationId}`);
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await received.promise;
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email').fill('admin@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/admin$/);
    release.resolve();
    await delivered.promise;
    await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('old-checkout');
  } finally { release.resolve(); }
});

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}
