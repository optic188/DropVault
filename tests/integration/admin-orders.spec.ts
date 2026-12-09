import type { APIRequestContext } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { confirmReservationPayment, expect, test } from '../fixtures.ts';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('order-offer', 'demo-arena', 'Order offer', 'skin', 1250, 100,
      '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('order-pool', 'order-offer', 'pooled', 10), ('order-serials', 'order-offer', 'numbered', 4);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'order-serials', generate_series(1, 4)
  `);
});

async function signIn(actor: APIRequestContext, email: string) {
  expect((await actor.post('/api/session', { data: { email, password: 'DropVault-Demo!' } })).status()).toBe(200);
}

async function deliver(actor: APIRequestContext, providerURL: string, checkoutId: string, eventId: string, type: 'succeeded' | 'failed') {
  const response = await actor.post(`${providerURL}/__test/deliveries`, { data: { eventId, providerPaymentId: checkoutId, type } });
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ received: true });
}

test('ADM-03 @payments lists a paid mixed order with its own signed webhook', async ({ request, playwright, apiURL, providerURL }) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const hold = await request.post('/api/reservations', { data: { items: [
      { stockId: 'order-pool', selection: { mode: 'pooled', quantity: 2 } },
      { stockId: 'order-serials', selection: { mode: 'serials', serials: [1, 3] } },
    ] } });
    expect(hold.status()).toBe(201);
    const { reservationId } = await hold.json();
    const { orderId } = await confirmReservationPayment(request, providerURL, reservationId, { eventId: 'adm03-success' });
    const response = await admin.get('/api/admin/orders');
    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(await response.json()).toEqual({ orders: [{
      orderId, buyerId: 'demo-player-1', ownerId: 'demo-player-1', purchasedAt: '2026-12-08T10:00:00.000Z',
      totalMinor: 5000, paymentStatus: 'confirmed', items: [
        { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-pool', stockType: 'pooled', quantity: 2 },
        { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-serials', stockType: 'numbered', serials: [1, 3] },
      ], webhookEvents: [{ eventId: 'adm03-success', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:00.000Z' }],
    }] });
  } finally { await admin.dispose(); }
});

test('ADM-03 @payments keeps gift ownership, saved amounts, and history of the order checkout', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const hold = await request.post('/api/reservations', { data: { items: [
      { stockId: 'order-pool', selection: { mode: 'pooled', quantity: 1 } },
      { stockId: 'order-serials', selection: { mode: 'serials', serials: [1, 3] } },
    ] } });
    expect(hold.status()).toBe(201);
    const { reservationId, expiresAt } = await hold.json();
    await database.query("UPDATE offers SET price_minor = 1777 WHERE id = 'order-offer'");
    const old = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'first-attempt' }, data: { reservationId } });
    expect(old.status()).toBe(201);
    const oldCheckout = (await old.json()).checkoutId;
    serverClock.set(new Date('2026-12-08T10:00:01.000Z'));
    await deliver(request, providerURL, oldCheckout, 'old-checkout-failed', 'failed');
    serverClock.set(new Date('2026-12-08T10:00:02.000Z'));
    const current = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'second-attempt' }, data: { reservationId } });
    expect(current.status()).toBe(201);
    const checkoutId = (await current.json()).checkoutId;
    serverClock.set(new Date('2026-12-08T10:00:03.000Z'));
    await deliver(request, providerURL, checkoutId, 'current-success', 'succeeded');
    const firstOrder = (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).orderId;

    serverClock.set(new Date('2026-12-08T10:00:04.000Z'));
    const gift = await request.post('/api/reservations', { data: { recipientId: 'demo-player-2', items: [
      { stockId: 'order-pool', selection: { mode: 'pooled', quantity: 1 } },
      { stockId: 'order-serials', selection: { mode: 'serials', serials: [2] } },
    ] } });
    expect(gift.status()).toBe(201);
    serverClock.set(new Date('2026-12-08T10:00:05.000Z'));
    const gifted = await confirmReservationPayment(request, providerURL, (await gift.json()).reservationId, { eventId: 'gift-success' });
    serverClock.set(new Date(new Date(expiresAt).getTime() + 1_000));
    await deliver(request, providerURL, checkoutId, 'current-success', 'succeeded');
    await deliver(request, providerURL, checkoutId, 'current-late-failure', 'failed');

    const response = await admin.get('/api/admin/orders');
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ orders: [
      { orderId: gifted.orderId, buyerId: 'demo-player-1', ownerId: 'demo-player-2', purchasedAt: '2026-12-08T10:00:05.000Z',
        totalMinor: 3554, paymentStatus: 'confirmed', items: [
          { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-pool', stockType: 'pooled', quantity: 1 },
          { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-serials', stockType: 'numbered', serials: [2] },
        ], webhookEvents: [{ eventId: 'gift-success', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:05.000Z' }] },
      { orderId: firstOrder, buyerId: 'demo-player-1', ownerId: 'demo-player-1', purchasedAt: '2026-12-08T10:00:03.000Z',
        totalMinor: 3750, paymentStatus: 'confirmed', items: [
          { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-pool', stockType: 'pooled', quantity: 1 },
          { offerId: 'order-offer', offerName: 'Order offer', stockId: 'order-serials', stockType: 'numbered', serials: [1, 3] },
        ], webhookEvents: [
          { eventId: 'current-success', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:03.000Z' },
          { eventId: 'current-late-failure', type: 'failed', outcome: 'ignored', receivedAt: '2026-12-08T10:07:01.000Z' },
        ] },
    ] });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(2);
    expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(4);
  } finally { await admin.dispose(); }
});

test('ADM-04 @payments only administrators can read orders', async ({ request, playwright, apiURL, providerURL, database }) => {
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const hold = await request.post('/api/reservations', { data: { items: [
      { stockId: 'order-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(hold.status()).toBe(201);
    await confirmReservationPayment(request, providerURL, (await hold.json()).reservationId);
    for (const [actor, status, code] of [[guest, 401, 'UNAUTHENTICATED'], [request, 403, 'FORBIDDEN']] as const) {
      const response = await actor.get('/api/admin/orders');
      expect(response.status()).toBe(status);
      expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
    }
    expect((await (await admin.get('/api/admin/orders')).json()).orders).toHaveLength(1);
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
    expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(1);
  } finally { await Promise.all([guest.dispose(), admin.dispose()]); }
});

test('ADM-03 @payments keeps orders without event history and orders equal instants deterministically', async ({ request, playwright, apiURL, providerURL, database }) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const makeHold = () => request.post('/api/reservations', { data: { items: [
      { stockId: 'order-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    const first = await makeHold();
    const withHistory = await confirmReservationPayment(request, providerURL, (await first.json()).reservationId, { eventId: 'tie-z' });
    await deliver(request, providerURL, withHistory.checkoutId, 'tie-a', 'failed');
    const second = await makeHold();
    const withoutHistory = await confirmReservationPayment(request, providerURL, (await second.json()).reservationId, { eventId: 'remove-event' });
    await database.query('DELETE FROM payment_webhook_events WHERE provider_payment_id = $1', [withoutHistory.checkoutId]);
    await database.query("UPDATE orders SET purchased_at = '2026-12-08T10:00:00.123456Z'");
    await database.query("UPDATE payment_webhook_events SET received_at = '2026-12-08T10:00:00.654321Z'");

    const firstRead = (await (await admin.get('/api/admin/orders')).json()).orders;
    const secondRead = (await (await admin.get('/api/admin/orders')).json()).orders;
    expect(secondRead).toEqual(firstRead);
    expect(firstRead.map((order: { orderId: string }) => order.orderId)).toEqual([withHistory.orderId, withoutHistory.orderId].sort());
    for (const order of firstRead) expect(order.purchasedAt).toBe('2026-12-08T10:00:00.123456Z');
    expect(firstRead.find((order: { orderId: string }) => order.orderId === withoutHistory.orderId).webhookEvents).toEqual([]);
    expect(firstRead.find((order: { orderId: string }) => order.orderId === withHistory.orderId).webhookEvents).toEqual([
      { eventId: 'tie-a', type: 'failed', outcome: 'ignored', receivedAt: '2026-12-08T10:00:00.654321Z' },
      { eventId: 'tie-z', type: 'succeeded', outcome: 'confirmed', receivedAt: '2026-12-08T10:00:00.654321Z' },
    ]);
  } finally { await admin.dispose(); }
});

type Counts = [number, number, number];
const counts = ([available, reserved, sold]: Counts) => ({ available, reserved, sold });

test.describe('ADM-02 live payment and expiry', () => {
  test.use({ expiryIntervalMs: 25 });
  test('ADM-02 @payments preserves exact admin stock vectors through real payment and expiry', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
    await database.query(`
      INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
      VALUES ('counter-offer', 'demo-arena', 'Counter offer', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z'),
        ('counter-control', 'demo-arena', 'Control offer', 'skin', 100, 10, '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z');
      INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
      VALUES ('counter-pool', 'counter-offer', 'pooled', 5), ('counter-numbers', 'counter-offer', 'numbered', 3),
        ('counter-control-pool', 'counter-control', 'pooled', 4);
      INSERT INTO stock_serials (stock_id, serial_number) SELECT 'counter-numbers', generate_series(1, 3)
    `);
    const admin = await playwright.request.newContext({ baseURL: apiURL });
    try {
      await signIn(request, 'player1@dropvault.test');
      await signIn(admin, 'admin@dropvault.test');
      async function expectCounters(pooled: Counts, numbered: Counts, total: Counts) {
        const detail = await admin.get('/api/admin/offers/counter-offer/stocks');
        expect(detail.status()).toBe(200);
        const { offerId, stocks } = await detail.json();
        expect(offerId).toBe('counter-offer');
        expect(stocks).toHaveLength(2);
        expect(stocks.find((stock: { id: string }) => stock.id === 'counter-pool')).toEqual({
          id: 'counter-pool', offerId, stockType: 'pooled', stockQuantity: 5, ...counts(pooled),
        });
        expect(stocks.find((stock: { id: string }) => stock.id === 'counter-numbers')).toEqual({
          id: 'counter-numbers', offerId, stockType: 'numbered', stockQuantity: 3, ...counts(numbered),
        });
        const control = await admin.get('/api/admin/offers/counter-control/stocks');
        expect(control.status()).toBe(200);
        expect(await control.json()).toEqual({ offerId: 'counter-control', stocks: [{
          id: 'counter-control-pool', offerId: 'counter-control', stockType: 'pooled', stockQuantity: 4, ...counts([4, 0, 0]),
        }] });
        const listing = await admin.get('/api/admin/offers');
        expect(listing.status()).toBe(200);
        const { offers } = await listing.json();
        for (const [id, stock] of [['counter-offer', counts(total)], ['counter-control', counts([4, 0, 0])]] as const) {
          expect(offers.find((offer: { id: string }) => offer.id === id)).toMatchObject({
            id, game: { id: 'demo-arena', name: 'Arena Legends' }, dropOpensAt: '2026-12-08T09:00:00.000000Z',
            dropEndsAt: '2026-12-09T12:00:00.000000Z', state: 'live', stock,
          });
        }
      }

      await expectCounters([5, 0, 0], [3, 0, 0], [8, 0, 0]);
      const first = await request.post('/api/reservations', { data: { items: [
        { stockId: 'counter-pool', selection: { mode: 'pooled', quantity: 2 } },
        { stockId: 'counter-numbers', selection: { mode: 'serials', serials: [1] } },
      ] } });
      expect(first.status()).toBe(201);
      await expectCounters([3, 2, 0], [2, 1, 0], [5, 3, 0]);
      await confirmReservationPayment(request, providerURL, (await first.json()).reservationId, { eventId: 'adm02-success' });
      await expectCounters([3, 0, 2], [2, 0, 1], [5, 0, 3]);
      const second = await request.post('/api/reservations', { data: { items: [
        { stockId: 'counter-pool', selection: { mode: 'pooled', quantity: 1 } },
        { stockId: 'counter-numbers', selection: { mode: 'serials', serials: [2] } },
      ] } });
      expect(second.status()).toBe(201);
      const hold = await second.json();
      await expectCounters([2, 1, 2], [1, 1, 1], [3, 2, 3]);
      serverClock.set(new Date(new Date(hold.expiresAt).getTime() - 1));
      await expectCounters([2, 1, 2], [1, 1, 1], [3, 2, 3]);
      serverClock.set(new Date(hold.expiresAt));
      await expect.poll(async () => (await database.query('SELECT status FROM reservations WHERE id = $1', [hold.reservationId])).rows[0].status).toBe('expired');
      await expectCounters([3, 0, 2], [2, 0, 1], [5, 0, 3]);
      const released = await database.query('SELECT released_at IS NOT NULL AS released FROM reservation_item_serials WHERE reservation_id = $1', [hold.reservationId]);
      expect(released.rows).toEqual([{ released: true }]);
    } finally { await admin.dispose(); }
  });
});
