import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './payment-fixtures.ts';

const offerId = 'admin-order-offer';
const pooledId = 'admin-order-pool';
const numberedId = 'admin-order-numbered';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('admin-order-offer', 'demo-arena', 'Admin order offer', 'skin', 1250, 20, '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('admin-order-pool', 'admin-order-offer', 'pooled', 10), ('admin-order-numbered', 'admin-order-offer', 'numbered', 4);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'admin-order-numbered', generate_series(1, 4)
  `);
});

test('ADM-03 @payments displays paid orders and their own signed webhook histories', async ({ apiURL, page, playwright, providerURL, serverClock }) => {
  const player = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signInRequest(player, 'player1@dropvault.test');
    const first = await createCheckout(player, [{ stockId: pooledId, selection: { mode: 'pooled', quantity: 2 } }]);
    await deliver(player, providerURL, first.checkoutId, 'admin-own-failed', 'failed');
    serverClock.set(new Date('2026-12-08T10:00:01Z'));
    await deliver(player, providerURL, first.checkoutId, 'admin-own-succeeded', 'succeeded');
    const own = await readConfirmed(player, first.checkoutId);

    serverClock.set(new Date('2026-12-08T10:00:02Z'));
    const second = await createCheckout(player, [{ stockId: numberedId, selection: { mode: 'serials', serials: [1, 3] } }], 'demo-player-2');
    await deliver(player, providerURL, second.checkoutId, 'admin-gift-succeeded', 'succeeded');
    const gift = await readConfirmed(player, second.checkoutId);
    serverClock.set(new Date('2026-12-08T10:00:03Z'));
    await deliver(player, providerURL, second.checkoutId, 'admin-gift-late-failed', 'failed');

    await signInPage(page, 'admin@dropvault.test');
    const response = await page.request.get('/api/admin/orders');
    expect(response.status()).toBe(200);
    const { orders } = await response.json() as { orders: AdminOrderResponse[] };
    expect(orders.map(order => order.orderId)).toEqual([gift.orderId, own.orderId]);
    expect(orders[0]).toMatchObject({ buyerId: 'demo-player-1', ownerId: 'demo-player-2',
      paymentStatus: 'confirmed', totalMinor: 2500, items: [{ offerId, offerName: 'Admin order offer',
        stockId: numberedId, stockType: 'numbered', serials: [1, 3] }] });
    expect(orders[1]).toMatchObject({ buyerId: 'demo-player-1', ownerId: 'demo-player-1',
      paymentStatus: 'confirmed', totalMinor: 2500, items: [{ offerId, offerName: 'Admin order offer',
        stockId: pooledId, stockType: 'pooled', quantity: 2 }] });
    expect(orders[0].webhookEvents.map(event => [event.eventId, event.type, event.outcome])).toEqual([
      ['admin-gift-succeeded', 'succeeded', 'confirmed'], ['admin-gift-late-failed', 'failed', 'ignored'],
    ]);
    expect(orders[1].webhookEvents.map(event => [event.eventId, event.type, event.outcome])).toEqual([
      ['admin-own-failed', 'failed', 'failed'], ['admin-own-succeeded', 'succeeded', 'confirmed'],
    ]);

    const ordersRegion = page.getByRole('region', { name: 'Orders' });
    await expect(ordersRegion.getByRole('article')).toHaveCount(2);
    await expect(ordersRegion.getByRole('article').nth(0)).toHaveAttribute('aria-label', `Order ${gift.orderId}`);
    await expect(ordersRegion.getByRole('article').nth(1)).toHaveAttribute('aria-label', `Order ${own.orderId}`);
    const giftCard = ordersRegion.getByRole('article', { name: `Order ${gift.orderId}` });
    const ownCard = ordersRegion.getByRole('article', { name: `Order ${own.orderId}` });
    await expect(giftCard.getByText('Buyer: demo-player-1')).toBeVisible();
    await expect(giftCard.getByText('Recipient: demo-player-2')).toBeVisible();
    await expect(giftCard.getByText('Serials: 1, 3')).toBeVisible();
    await expect(ownCard.getByText('Quantity: 2')).toBeVisible();
    for (const [card, expected] of [[giftCard, orders[0]], [ownCard, orders[1]]] as const) {
      await expect(card.getByText('Payment status: confirmed')).toBeVisible();
      await expect(card.getByText('Total (minor units): 2500')).toBeVisible();
      await expect(card.getByText('Admin order offer')).toBeVisible();
      await expect(card.locator('time').first()).toHaveText(expected.purchasedAt);
      await expect(card.getByRole('list', { name: 'Webhook history' }).getByRole('listitem')).toContainText(expected.webhookEvents.map(event => event.eventId));
      for (const event of expected.webhookEvents) await assertEvent(card, event);
    }
    await expect(giftCard.getByText('admin-own-succeeded')).toHaveCount(0);
    await expect(ownCard.getByText('admin-gift-succeeded')).toHaveCount(0);
  } finally { await player.dispose(); }
});

test('ADM-04 denies order history to guests and players', async ({ page }) => {
  const guest = await page.request.get('/api/admin/orders');
  expect(guest.status()).toBe(401);
  expect(await guest.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('region', { name: 'Orders' })).toHaveCount(0);
  await signInForm(page, 'player1@dropvault.test');
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
  const denied = await page.request.get('/api/admin/orders');
  expect(denied.status()).toBe(403);
  expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('region', { name: 'Orders' })).toHaveCount(0);
});

interface AdminOrderResponse {
  orderId: string;
  purchasedAt: string;
  webhookEvents: { eventId: string; type: string; outcome: string; receivedAt: string }[];
}
type Item = { stockId: string; selection: { mode: 'pooled'; quantity: number } | { mode: 'serials'; serials: number[] } };

async function signInRequest(actor: APIRequestContext, email: string) {
  expect((await actor.post('/api/session', { data: { email, password: 'DropVault-Demo!' } })).status()).toBe(200);
}

async function signInForm(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function signInPage(page: Page, email: string) {
  await page.goto('/admin');
  await signInForm(page, email);
  await expect(page.getByRole('heading', { name: 'Back office' })).toBeVisible();
}

async function createCheckout(actor: APIRequestContext, items: Item[], recipientId?: string) {
  const reservation = await actor.post('/api/reservations', { data: { items, ...(recipientId ? { recipientId } : {}) } });
  expect(reservation.status()).toBe(201);
  const { reservationId } = await reservation.json() as { reservationId: string };
  const response = await actor.post('/api/checkouts', { headers: { 'Idempotency-Key': reservationId }, data: { reservationId } });
  expect(response.status()).toBe(201);
  return await response.json() as { checkoutId: string };
}

async function deliver(actor: APIRequestContext, providerURL: string, providerPaymentId: string, eventId: string, type: 'failed' | 'succeeded') {
  const response = await actor.post(`${providerURL}/__test/deliveries`, { data: { eventId, providerPaymentId, type } });
  expect(response.status()).toBe(200);
}

async function readConfirmed(actor: APIRequestContext, checkoutId: string): Promise<{ orderId: string }> {
  const response = await actor.get(`/api/checkouts/${checkoutId}`);
  expect(response.status()).toBe(200);
  const body = await response.json() as { orderId?: string; status: string };
  expect(body.status).toBe('confirmed');
  expect(body.orderId).toBeTruthy();
  return { orderId: body.orderId! };
}

async function assertEvent(card: Locator, event: AdminOrderResponse['webhookEvents'][number]) {
  const item = card.getByRole('listitem').filter({ hasText: event.eventId });
  await expect(item.getByText(`Type: ${event.type}`)).toBeVisible();
  await expect(item.getByText(`Outcome: ${event.outcome}`)).toBeVisible();
  await expect(item.locator('time')).toHaveText(event.receivedAt);
}
