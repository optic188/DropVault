import type { Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './payment-fixtures.ts';

const stockId = 'payment-ui-pool';

test.use({ expiryIntervalMs: 100 });

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('payment-ui-offer', 'demo-arena', 'Payment UI offer', 'skin', 1250, 10,
      '2026-12-08T09:00:00Z', '2026-12-09T10:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('payment-ui-pool', 'payment-ui-offer', 'pooled', 3)
  `);
});

test('PAY-01 @payments returns before the signed webhook and restores the confirmed checkout', async ({ page, providerURL, webhookControl }) => {
  await signIn(page);
  const { reservationId, expiresAt } = await reserve(page);
  webhookControl.hold();
  let posts = 0;
  const reads: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/checkouts' && request.method() === 'POST') posts += 1;
    if (path.startsWith('/api/checkouts/') && request.method() === 'GET') reads.push(path);
  });
  await page.goto(`/checkout/${reservationId}`);
  const [created] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/checkouts' && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Continue to payment' }).click(),
  ]);
  expect(created.status()).toBe(201);
  const { checkoutId }: { checkoutId: string } = await created.json();
  await expect(page.getByRole('heading', { name: 'Mock payment' })).toBeVisible();
  expect(new URL(page.url()).origin).toBe(providerURL);
  const providerState = await (await page.request.get(`${providerURL}/__test/state`)).json();
  expect(providerState.sessions).toHaveLength(1);
  expect(providerState.sessions[0].returnUrl).toContain(`/checkout/${reservationId}`);
  await page.getByRole('button', { name: 'Succeed' }).click();
  await expect(page).toHaveURL(new RegExp(`/checkout/${reservationId}$`));
  await expect(page.getByText('Payment status: in_progress')).toBeVisible();
  await expect.poll(() => webhookControl.pending()).toBe(1);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain(checkoutId);
  await expect(page.locator('time')).toHaveText(expiresAt);
  webhookControl.release();
  await expect(page.getByText('Payment status: confirmed')).toBeVisible({ timeout: 10_000 });
  const order = await page.getByText(/^Order ID:/).textContent();
  expect(order).toBeTruthy();
  const before = reads.length;
  await page.reload();
  await expect(page.getByText('Payment status: confirmed')).toBeVisible();
  await expect(page.getByText(order!)).toBeVisible();
  expect(posts).toBe(1);
  expect(reads.slice(before)).toContain(`/api/checkouts/${checkoutId}`);
});

test('PAY-07 @payments recovers a delayed provider session with the same key after reload', async ({ page, providerURL }) => {
  expect((await page.request.post(`${providerURL}/__test/config`, { data: { sessionDelayMs: 4_000 } })).status()).toBe(200);
  await signIn(page);
  const { reservationId, expiresAt } = await reserve(page);
  const keys: string[] = [];
  const bodies: unknown[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/checkouts' && request.method() === 'POST') {
      keys.push(request.headers()['idempotency-key']);
      bodies.push(request.postDataJSON());
    }
  });
  await page.goto(`/checkout/${reservationId}`);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect.poll(async () => (await (await page.request.get(`${providerURL}/__test/state`)).json()).sessions.length).toBe(1);
  expect(keys).toHaveLength(1);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain(keys[0]);
  await page.reload();
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[1]).toBe(keys[0]);
  expect(bodies).toEqual([{ reservationId }, { reservationId }]);
  await expect(page.getByText('Waiting for the payment page…')).toBeVisible();
  await expect(page.locator('time')).toHaveText(expiresAt);
  const replay = await page.request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'fresh-replay-key' }, data: { reservationId } });
  expect(replay.status()).toBe(200);
  const { checkoutId }: { checkoutId: string } = await replay.json();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain(checkoutId);
  const otherReservation = await reserve(page);
  const conflict = await page.request.post('/api/checkouts', {
    headers: { 'Idempotency-Key': keys[0] }, data: { reservationId: otherReservation.reservationId },
  });
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  await expect(page.getByRole('heading', { name: 'Mock payment' })).toBeVisible({ timeout: 12_000 });
  const providerState = await (await page.request.get(`${providerURL}/__test/state`)).json();
  expect(providerState.sessions).toHaveLength(1);
  expect(providerState.sessions[0].providerPaymentId).toBe(checkoutId);
  expect(keys).toHaveLength(2);
});

test('PAY-02 @payments shows failure while held and expiry after the deadline', async ({ page, serverClock }) => {
  await signIn(page);
  const { reservationId, expiresAt } = await reserve(page);
  await page.goto(`/checkout/${reservationId}`);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page.getByRole('heading', { name: 'Mock payment' })).toBeVisible();
  await page.getByRole('button', { name: 'Fail' }).click();
  await expect(page.getByText('Payment status: failed')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Status: active', { exact: true })).toBeVisible();
  await expect(page.locator('time')).toHaveText(expiresAt);
  const held = await (await page.request.get('/api/offers/payment-ui-offer/stocks')).json();
  expect(held.stocks.find((stock: { id: string }) => stock.id === stockId).available).toBe(2);
  serverClock.set(new Date(expiresAt));
  await expect(page.getByText('Payment status: expired')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Status: expired', { exact: true })).toBeVisible({ timeout: 10_000 });
  const released = await (await page.request.get('/api/offers/payment-ui-offer/stocks')).json();
  expect(released.stocks.find((stock: { id: string }) => stock.id === stockId).available).toBe(3);
  await expect(page.locator('time')).toHaveText(expiresAt);
});

test('PAY-05 @payments follows failed to succeeded on the same checkout', async ({ page, providerURL, serverClock, database }) => {
  await signIn(page);
  const { reservationId, expiresAt } = await reserve(page);
  await page.goto(`/checkout/${reservationId}`);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page.getByRole('heading', { name: 'Mock payment' })).toBeVisible();
  await page.getByRole('button', { name: 'Fail' }).click();
  await expect(page.getByText('Payment status: failed')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Status: active', { exact: true })).toBeVisible();
  await expect(page.locator('time')).toHaveText(expiresAt);
  const saved = await page.evaluate(id => JSON.parse(sessionStorage.getItem(`dropvault.checkout.${id}`)!), reservationId) as { checkoutId: string };
  const event = { eventId: 'payment-ui-later-success', providerPaymentId: saved.checkoutId, type: 'succeeded' };
  const success = await page.request.post(`${providerURL}/__test/deliveries`, { data: event });
  expect(success.status()).toBe(200);
  await expect(page.getByText('Payment status: confirmed')).toBeVisible({ timeout: 10_000 });
  const order = await page.getByText(/^Order ID:/).textContent();
  serverClock.set(new Date(Date.parse(expiresAt) + 1_000));
  expect((await page.request.post(`${providerURL}/__test/deliveries`, { data: event })).status()).toBe(200);
  await page.reload();
  await expect(page.getByText('Payment status: confirmed')).toBeVisible();
  await expect(page.getByText(order!)).toBeVisible();
  expect((await database.query('SELECT id FROM orders WHERE reservation_id = $1', [reservationId])).rowCount).toBe(1);
});

test('PAY-06 @payments shows the late refund after the last unit is sold to another player', async ({ page, browser, baseURL, database, providerURL, serverClock }) => {
  await database.query('UPDATE stocks SET stock_quantity = 1 WHERE id = $1', [stockId]);
  await signIn(page);
  const first = await reserve(page);
  await page.goto(`/checkout/${first.reservationId}`);
  const [created] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/checkouts' && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Continue to payment' }).click(),
  ]);
  const { checkoutId }: { checkoutId: string } = await created.json();
  await expect(page.getByRole('heading', { name: 'Mock payment' })).toBeVisible();
  await page.goto(`${baseURL}/checkout/${first.reservationId}`);
  serverClock.set(new Date(Date.parse(first.expiresAt) + 30_000));
  await expect(page.getByText('Payment status: expired')).toBeVisible({ timeout: 10_000 });

  const other = await browser.newContext({ baseURL });
  try {
    const buyer = await other.newPage();
    await signIn(buyer, 'player2@dropvault.test');
    const second = await reserve(buyer);
    await buyer.goto(`/checkout/${second.reservationId}`);
    await buyer.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(buyer.getByRole('heading', { name: 'Mock payment' })).toBeVisible();
    await buyer.getByRole('button', { name: 'Succeed' }).click();
    await expect(buyer.getByText('Payment status: confirmed')).toBeVisible({ timeout: 10_000 });
    const event = { eventId: 'payment-ui-late-success', providerPaymentId: checkoutId, type: 'succeeded' };
    expect((await page.request.post(`${providerURL}/__test/deliveries`, { data: event })).status()).toBe(200);
    await expect(page.getByText('Payment status: expired')).toBeVisible();
    await expect(page.getByText('Refund status: succeeded')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/^Order ID:/)).toHaveCount(0);
    expect((await page.request.post(`${providerURL}/__test/deliveries`, { data: event })).status()).toBe(200);
    const providerState = await (await page.request.get(`${providerURL}/__test/state`)).json();
    expect(providerState.refunds).toHaveLength(1);
    expect(providerState.refunds[0]).toMatchObject({ providerPaymentId: checkoutId, amountMinor: 1250 });
    expect((await database.query('SELECT id FROM orders WHERE reservation_id = $1', [first.reservationId])).rowCount).toBe(0);
    expect((await database.query('SELECT id FROM orders WHERE reservation_id = $1', [second.reservationId])).rowCount).toBe(1);
    const stocks = await (await page.request.get('/api/offers/payment-ui-offer/stocks')).json();
    expect(stocks.stocks.find((stock: { id: string }) => stock.id === stockId).available).toBe(0);
    await page.reload();
    await expect(page.getByText('Payment status: expired')).toBeVisible();
    await expect(page.getByText('Refund status: succeeded')).toBeVisible();
  } finally { await other.close(); }
});

async function signIn(page: Page, email = 'player1@dropvault.test') {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}

async function reserve(page: Page): Promise<{ reservationId: string; expiresAt: string }> {
  const response = await page.request.post('/api/reservations', { data: {
    items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }],
  } });
  expect(response.status()).toBe(201);
  return response.json();
}
