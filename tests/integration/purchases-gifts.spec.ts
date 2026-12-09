import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { APIRequestContext } from '@playwright/test';
import type { Pool } from 'pg';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { confirmReservationPayment, expect, test } from '../fixtures.ts';

test.use({ trace: 'off' });

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('users-offer', 'demo-arena', 'Users offer', 'skin', 1250, 10,
      '2026-12-08T09:00:00Z', '2026-12-09T12:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('users-pool', 'users-offer', 'pooled', 10), ('users-serials', 'users-offer', 'numbered', 4);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'users-serials', generate_series(1, 4)
  `);
});

async function signIn(request: APIRequestContext, email: string) {
  expect((await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } })).status()).toBe(200);
}

async function giftReservation(request: APIRequestContext, recipientId = 'demo-player-2') {
  const response = await request.post('/api/reservations', { data: { recipientId, items: [
    { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  expect(response.status()).toBe(201);
  return await response.json() as { reservationId: string; expiresAt: string };
}

async function inboxToken(request: APIRequestContext) {
  const response = await request.get('/api/gifts/inbox');
  expect(response.status()).toBe(200);
  const { gifts } = await response.json() as { gifts: { claimPath: string }[] };
  expect(gifts.length).toBe(1);
  return new URL(gifts[0].claimPath, 'http://localhost').hash.slice('#token='.length);
}

async function startIsolatedApi(pool: Pool, providerURL: string, webhookSecret: string, clock: Date, port = 0) {
  const env: NodeJS.ProcessEnv = { ...process.env, DROPVAULT_RESTART_CONFIG: JSON.stringify(pool.options),
    DROPVAULT_RESTART_PROVIDER: providerURL, DROPVAULT_RESTART_WEBHOOK_SECRET: webhookSecret,
    DROPVAULT_RESTART_CLOCK: clock.toISOString(), DROPVAULT_RESTART_PORT: String(port) };
  delete env.DATABASE_URL;
  delete env.DROPVAULT_TEST_DATABASE_URL;
  delete env.SESSION_SECRET;
  const child = fork(new URL('./api-restart-process.ts', import.meta.url), { env, execArgv: [] });
  const exited = once(child, 'exit');
  const [url] = await Promise.race([once(child, 'message') as Promise<[string]>, exited.then(() => {
    throw new Error('Isolated API exited before readiness.');
  })]);
  return { url, async stop() { if (child.connected) child.disconnect(); await exited; } };
}

test('PLY-01 @payments lists a paid mixed purchase with its existing receipt', async ({ request, providerURL }) => {
  expect((await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 2 } },
    { stockId: 'users-serials', selection: { mode: 'serials', serials: [1, 3] } },
  ] } });
  expect(hold.status()).toBe(201);
  const { reservationId } = await hold.json();
  const { orderId } = await confirmReservationPayment(request, providerURL, reservationId);
  const response = await request.get('/api/purchases');
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ purchases: [{
    orderId, purchasedAt: '2026-12-08T10:00:00.000Z', status: 'confirmed', totalMinor: 5000,
    receiptId: expect.any(String), items: [
      { offerId: 'users-offer', offerName: 'Users offer', stockId: 'users-pool', stockType: 'pooled', quantity: 2 },
      { offerId: 'users-offer', offerName: 'Users offer', stockId: 'users-serials', stockType: 'numbered', serials: [1, 3] },
    ],
  }] });
});

test('INV-04 PLY-02 PLY-03 PLY-04 @payments preserves the chosen serial and isolates purchases after logout', async ({ request, playwright, apiURL, providerURL, database }) => {
  const second = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(second, 'player2@dropvault.test');
    const firstHold = await request.post('/api/reservations', { data: { items: [
      { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 2 } },
    ] } });
    expect(firstHold.status()).toBe(201);
    await database.query("UPDATE offers SET price_minor = 9999 WHERE id = 'users-offer'");
    const first = await confirmReservationPayment(request, providerURL, (await firstHold.json()).reservationId);
    const secondHold = await second.post('/api/reservations', { data: { items: [
      { stockId: 'users-serials', selection: { mode: 'any_available' } },
    ] } });
    expect(secondHold.status()).toBe(201);
    const { reservationId: secondId } = await secondHold.json() as { reservationId: string };
    const held = await second.get(`/api/reservations/${secondId}`);
    expect(held.status()).toBe(200);
    const { items } = await held.json() as { items: { stockId: string; serials: number[] }[] };
    expect(items).toHaveLength(1);
    expect(items[0].stockId).toBe('users-serials');
    expect(items[0].serials).toHaveLength(1);
    expect([1, 2, 3, 4]).toContain(items[0].serials[0]);
    const ownSecond = await confirmReservationPayment(second, providerURL, secondId);
    const gift = await giftReservation(request);
    const gifted = await confirmReservationPayment(request, providerURL, gift.reservationId);
    const firstPurchases = (await (await request.get('/api/purchases')).json()).purchases;
    const secondPurchases = (await (await second.get('/api/purchases')).json()).purchases;
    expect(firstPurchases.map((purchase: { orderId: string }) => purchase.orderId)).toEqual([first.orderId]);
    expect(firstPurchases[0]).toMatchObject({ totalMinor: 2500, items: [{ stockId: 'users-pool', quantity: 2 }] });
    expect(secondPurchases.map((purchase: { orderId: string }) => purchase.orderId).sort())
      .toEqual([ownSecond.orderId, gifted.orderId].sort());
    expect(secondPurchases.find((purchase: { orderId: string }) => purchase.orderId === ownSecond.orderId))
      .toMatchObject({ totalMinor: 9999, items: [{ stockId: 'users-serials', serials: items[0].serials }] });
    const receiptIds = [...firstPurchases, ...secondPurchases].map((purchase: { receiptId: string }) => purchase.receiptId);
    expect(new Set(receiptIds).size).toBe(3);
    for (const id of receiptIds) expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)).toBe(true);
    expect((await request.delete('/api/session')).status()).toBe(204);
    for (const path of ['/api/session', '/api/purchases', '/api/gifts/inbox']) {
      const response = await request.get(path);
      expect(response.status()).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    }
  } finally { await second.dispose(); }
});

test('GFT-01 @payments a paid gift appears only to its recipient with one inbox delivery', async ({ request, playwright, apiURL, providerURL, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await giftReservation(request);
    const { checkoutId, orderId, eventId } = await confirmReservationPayment(request, providerURL, gift.reservationId);
    expect(await (await request.get('/api/purchases')).json()).toEqual({ purchases: [] });
    const bought = await (await recipient.get('/api/purchases')).json();
    expect(bought.purchases).toHaveLength(1);
    expect(bought.purchases[0]).toMatchObject({ orderId, status: 'confirmed', totalMinor: 1250,
      receiptId: expect.any(String), items: [{ stockId: 'users-pool', stockType: 'pooled', quantity: 1 }] });
    const savedReceipt = await database.query('SELECT id FROM receipts WHERE order_id = $1', [orderId]);
    expect(bought.purchases[0].receiptId).toBe(savedReceipt.rows[0].id);
    const buyerInbox = await request.get('/api/gifts/inbox');
    expect(buyerInbox.status()).toBe(200);
    expect((await buyerInbox.json()).gifts.length).toBe(0);
    const inbox = await recipient.get('/api/gifts/inbox');
    expect(inbox.status()).toBe(200);
    const deliveries = (await inbox.json()).gifts;
    expect(deliveries.length).toBe(1);
    expect(deliveries[0].orderId).toBe(orderId);
    expect(/^\/gifts\/claim#token=[A-Za-z0-9_-]{43}$/.test(deliveries[0].claimPath)).toBe(true);
    expect(deliveries[0].expiresAt).toBe('2026-12-09T10:00:00.000Z');
    const token = new URL(deliveries[0].claimPath, 'http://localhost').hash.slice('#token='.length);
    const claimRow = await database.query<{ token_hash: Buffer }>('SELECT token_hash FROM gift_claims WHERE order_id = $1', [orderId]);
    expect(claimRow.rows[0].token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    const replay = await request.post(`${providerURL}/__test/deliveries`, { data: { eventId, providerPaymentId: checkoutId, type: 'succeeded' } });
    expect(replay.status()).toBe(200);
    const afterReplay = (await (await recipient.get('/api/gifts/inbox')).json()).gifts;
    expect(afterReplay.length).toBe(1);
    expect(afterReplay[0].claimPath === deliveries[0].claimPath).toBe(true);
  } finally { await recipient.dispose(); }
});

test('GFT-01 SEC-02 @payments an explicit recipient equal to the buyer still receives one claim', async ({ request, providerURL, database }) => {
  await signIn(request, 'player1@dropvault.test');
  const gift = await giftReservation(request, 'demo-player-1');
  const payment = await confirmReservationPayment(request, providerURL, gift.reservationId);
  const purchases = (await (await request.get('/api/purchases')).json()).purchases;
  expect(purchases.length).toBe(1);
  expect(purchases[0].orderId).toBe(payment.orderId);
  const token = await inboxToken(request);
  const claim = await request.post('/api/gifts/claim', { data: { token } });
  expect(claim.status()).toBe(200);
  expect(await claim.json()).toEqual(purchases[0]);
  expect((await (await request.get('/api/gifts/inbox')).json()).gifts.length).toBe(0);
  expect((await database.query('SELECT order_id FROM gift_claims')).rowCount).toBe(1);
  expect((await database.query('SELECT order_id FROM gift_deliveries')).rowCount).toBe(1);
});

test('GFT-02 @payments claims once and concurrent claims preserve the original receipt', async ({ request, playwright, apiURL, providerURL, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  const otherSession = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    await signIn(otherSession, 'player2@dropvault.test');
    const first = await giftReservation(request);
    await confirmReservationPayment(request, providerURL, first.reservationId);
    const purchase = (await (await recipient.get('/api/purchases')).json()).purchases[0];
    const token = await inboxToken(recipient);
    const claimed = await recipient.post('/api/gifts/claim', { data: { token } });
    expect(claimed.status()).toBe(200);
    expect(await claimed.json()).toEqual(purchase);
    const repeated = await recipient.post('/api/gifts/claim', { data: { token } });
    expect(repeated.status()).toBe(404);
    expect(await repeated.json()).toMatchObject({ error: { code: 'GIFT_CLAIM_UNAVAILABLE' } });
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(0);
    expect((await (await recipient.get('/api/purchases')).json()).purchases).toContainEqual(purchase);

    const fresh = await giftReservation(request);
    await confirmReservationPayment(request, providerURL, fresh.reservationId);
    const freshToken = await inboxToken(recipient);
    const before = await (await recipient.get('/api/purchases')).json();
    const attempts = await Promise.all([recipient, otherSession].map(actor => actor.post('/api/gifts/claim', { data: { token: freshToken } })));
    expect(attempts.map(result => result.status()).sort()).toEqual([200, 404]);
    const successful = attempts.find(result => result.status() === 200)!;
    expect(before.purchases).toContainEqual(await successful.json());
    expect(await (await recipient.get('/api/purchases')).json()).toEqual(before);
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(2);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(2);
  } finally { await Promise.all([recipient.dispose(), otherSession.dispose()]); }
});

test('GFT-03 @payments inbox checks expiry after waiting for a database lock', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await giftReservation(request);
    await confirmReservationPayment(request, providerURL, gift.reservationId);
    const { gifts } = await (await recipient.get('/api/gifts/inbox')).json();
    expect(gifts.length).toBe(1);
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE gift_claims IN ACCESS EXCLUSIVE MODE');
      const read = recipient.get('/api/gifts/inbox');
      void read.catch(() => undefined);
      await expect.poll(async () => (await database.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE '%gift_deliveries.claim_token%'`)).rows[0].n).toBeGreaterThan(0);
      serverClock.set(new Date(gifts[0].expiresAt));
      await client.query('COMMIT');
      const response = await read;
      expect(response.status()).toBe(200);
      expect((await response.json()).gifts.length).toBe(0);
    } finally { await client.query('ROLLBACK'); client.release(); }
  } finally { await recipient.dispose(); }
});

test('GFT-03 GFT-06 SEC-02 @payments unavailable claims are private and do not consume a gift', async ({ request, playwright, apiURL, providerURL, serverClock }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    const first = await giftReservation(request);
    const firstPayment = await confirmReservationPayment(request, providerURL, first.reservationId);
    const purchase = (await (await recipient.get('/api/purchases')).json()).purchases[0];
    const token = await inboxToken(recipient);

    const unknown = await recipient.post('/api/gifts/claim', { data: { token: 'unknown-token' } });
    expect(unknown.status()).toBe(404);
    const error = await unknown.json();
    expect(error).toEqual({ error: { code: 'GIFT_CLAIM_UNAVAILABLE', message: expect.any(String) } });
    const foreign = await request.post('/api/gifts/claim', { data: { token } });
    expect(foreign.status()).toBe(404);
    expect(await foreign.json()).toEqual(error);
    for (const [actor, expected, code] of [[guest, 401, 'UNAUTHENTICATED'], [admin, 403, 'FORBIDDEN']] as const) {
      for (const path of ['/api/purchases', '/api/gifts/inbox']) {
        const response = await actor.get(path);
        expect(response.status()).toBe(expected);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
      const response = await actor.post('/api/gifts/claim', { data: { token } });
      expect(response.status()).toBe(expected);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
    const malformed = await recipient.post('/api/gifts/claim', { data: {} });
    expect(malformed.status()).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(1);
    const claimed = await recipient.post('/api/gifts/claim', { data: { token } });
    expect(claimed.status()).toBe(200);
    expect(await claimed.json()).toEqual(purchase);
    expect(purchase.orderId).toBe(firstPayment.orderId);
    const used = await recipient.post('/api/gifts/claim', { data: { token } });
    expect(used.status()).toBe(404);
    expect(await used.json()).toEqual(error);

    const second = await giftReservation(request);
    await confirmReservationPayment(request, providerURL, second.reservationId);
    const expiredToken = await inboxToken(recipient);
    const before = await (await recipient.get('/api/purchases')).json();
    serverClock.set(new Date('2026-12-09T10:00:00.000Z'));
    await signIn(recipient, 'player2@dropvault.test');
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(0);
    const expired = await recipient.post('/api/gifts/claim', { data: { token: expiredToken } });
    expect(expired.status()).toBe(404);
    expect(await expired.json()).toEqual(error);
    expect(await (await recipient.get('/api/purchases')).json()).toEqual(before);
  } finally { await Promise.all([recipient.dispose(), guest.dispose(), admin.dispose()]); }
});

test('GFT-03 @payments claim checks expiry after waiting for its row lock', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await giftReservation(request);
    const { orderId } = await confirmReservationPayment(request, providerURL, gift.reservationId);
    const before = await (await recipient.get('/api/purchases')).json();
    const token = await inboxToken(recipient);
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT order_id FROM gift_claims WHERE order_id = $1 FOR UPDATE', [orderId]);
      const pending = recipient.post('/api/gifts/claim', { data: { token } });
      void pending.catch(() => undefined);
      await expect.poll(async () => (await database.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT gift_claims.order_id%'`)).rows[0].n).toBeGreaterThan(0);
      serverClock.set(new Date('2026-12-09T10:00:00.000Z'));
      await client.query('COMMIT');
      const expired = await pending;
      expect(expired.status()).toBe(404);
      expect(await expired.json()).toMatchObject({ error: { code: 'GIFT_CLAIM_UNAVAILABLE' } });
      expect((await database.query('SELECT claimed_at FROM gift_claims WHERE order_id = $1', [orderId])).rows[0].claimed_at).toBeNull();
      await signIn(recipient, 'player2@dropvault.test');
      expect(await (await recipient.get('/api/purchases')).json()).toEqual(before);
    } finally { await client.query('ROLLBACK'); client.release(); }
  } finally { await recipient.dispose(); }
});

test('GFT-04 @payments paid gift quota survives claim and another link expiry', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await database.query("UPDATE offers SET per_player_limit = 3 WHERE id = 'users-offer'");
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const first = await giftReservation(request);
    const firstOrder = await confirmReservationPayment(request, providerURL, first.reservationId);
    const second = await giftReservation(request);
    const secondOrder = await confirmReservationPayment(request, providerURL, second.reservationId);
    const ownHold = await recipient.post('/api/reservations', { data: { items: [
      { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(ownHold.status()).toBe(201);
    await confirmReservationPayment(recipient, providerURL, (await ownHold.json()).reservationId);
    const inbox = (await (await recipient.get('/api/gifts/inbox')).json()).gifts as { orderId: string; claimPath: string }[];
    expect(inbox.length).toBe(2);
    const firstPath = inbox.find(item => item.orderId === firstOrder.orderId)!.claimPath;
    const secondPath = inbox.find(item => item.orderId === secondOrder.orderId)!.claimPath;
    const firstToken = new URL(firstPath, 'http://localhost').hash.slice('#token='.length);
    const secondToken = new URL(secondPath, 'http://localhost').hash.slice('#token='.length);
    const before = await (await recipient.get('/api/purchases')).json();
    const extraOwn = () => recipient.post('/api/reservations', { data: { items: [
      { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    const extraGift = () => request.post('/api/reservations', { data: { recipientId: 'demo-player-2', items: [
      { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    for (const response of await Promise.all([extraOwn(), extraGift()])) {
      expect(response.status()).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'PURCHASE_LIMIT_REACHED' } });
    }
    const ownBuyer = await request.post('/api/reservations', { data: { items: [
      { stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } },
    ] } });
    expect(ownBuyer.status()).toBe(201);
    await confirmReservationPayment(request, providerURL, (await ownBuyer.json()).reservationId);
    const stockBefore = await (await request.get('/api/offers/users-offer/stocks')).json();
    expect((await recipient.post('/api/gifts/claim', { data: { token: firstToken } })).status()).toBe(200);
    expect(await (await request.get('/api/offers/users-offer/stocks')).json()).toEqual(stockBefore);
    expect((await extraOwn()).status()).toBe(409);
    expect((await extraGift()).status()).toBe(409);
    serverClock.set(new Date('2026-12-09T10:00:00.000Z'));
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(0);
    expect((await recipient.post('/api/gifts/claim', { data: { token: secondToken } })).status()).toBe(404);
    expect(await (await recipient.get('/api/purchases')).json()).toEqual(before);
    expect((await extraOwn()).status()).toBe(409);
    expect((await extraGift()).status()).toBe(409);
    expect(await (await request.get('/api/offers/users-offer/stocks')).json()).toEqual(stockBefore);
  } finally { await recipient.dispose(); }
});

test('GFT-05 @payments concurrent gifts and direct purchases cannot exceed recipient quota', async ({ request, playwright, apiURL, providerURL, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await database.query("UPDATE offers SET per_player_limit = 2 WHERE id = 'users-offer'");
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const attempts = [request, recipient, request, recipient].map((actor, index) => ({ actor, body: {
      ...(index % 2 === 0 ? { recipientId: 'demo-player-2' } : {}),
      items: [{ stockId: 'users-pool', selection: { mode: 'pooled', quantity: 1 } }],
    } }));
    const responses = await Promise.all(attempts.map(({ actor, body }) => actor.post('/api/reservations', { data: body })));
    expect(responses.map(response => response.status()).sort()).toEqual([201, 201, 409, 409]);
    const held: { actor: APIRequestContext; reservationId: string }[] = [];
    for (const [index, response] of responses.entries()) {
      if (response.status() === 201) held.push({ actor: attempts[index].actor, reservationId: (await response.json()).reservationId });
      else expect(await response.json()).toMatchObject({ error: { code: 'PURCHASE_LIMIT_REACHED' } });
    }
    expect((await database.query("SELECT id FROM reservations WHERE beneficiary_id = 'demo-player-2' AND status = 'active'")).rowCount).toBe(2);
    await Promise.all(held.map(item => confirmReservationPayment(item.actor, providerURL, item.reservationId)));
    expect((await database.query("SELECT id FROM reservations WHERE beneficiary_id = 'demo-player-2' AND status = 'confirmed'")).rowCount).toBe(2);
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(2);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(2);
    expect((await (await recipient.get('/api/purchases')).json()).purchases).toHaveLength(2);
    expect((await (await request.get('/api/offers/users-offer/stocks')).json()).stocks.find((stock: { id: string }) => stock.id === 'users-pool').available).toBe(8);
  } finally { await recipient.dispose(); }
});

test('GFT-01 @payments delivery failure rolls back payment confirmation and permits webhook replay', async ({ request, playwright, apiURL, providerURL, database }) => {
  const recipient = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(request, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await giftReservation(request);
    const checkout = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'gift-rollback' }, data: { reservationId: gift.reservationId } });
    expect(checkout.status()).toBe(201);
    const { checkoutId } = await checkout.json();
    await database.query(`CREATE FUNCTION fail_gift_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'sensitive-test-marker'; END $$;
      CREATE TRIGGER fail_gift_delivery BEFORE INSERT ON gift_deliveries FOR EACH ROW EXECUTE FUNCTION fail_gift_delivery()`);
    const event = { eventId: 'gift-delivery-retry', providerPaymentId: checkoutId, type: 'succeeded' };
    const logs: string[] = [];
    const originalError = console.error;
    let failure;
    try {
      console.error = (...values: unknown[]) => { logs.push(values.map(String).join(' ')); };
      failure = await request.post(`${providerURL}/__test/deliveries`, { data: event });
    } finally { console.error = originalError; }
    expect(failure.status()).toBe(500);
    expect(logs.some(line => line.includes('Could not create gift delivery.'))).toBe(true);
    expect(logs.some(line => line.includes('sensitive-test-marker'))).toBe(false);
    expect((await (await request.get(`/api/reservations/${gift.reservationId}`)).json()).status).toBe('active');
    expect((await (await request.get(`/api/checkouts/${checkoutId}`)).json()).status).toBe('in_progress');
    for (const table of ['orders', 'receipts', 'gift_claims', 'gift_deliveries', 'payment_webhook_events']) {
      expect((await database.query(`SELECT * FROM ${table}`)).rowCount).toBe(0);
    }
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(0);
    await database.query('DROP TRIGGER fail_gift_delivery ON gift_deliveries; DROP FUNCTION fail_gift_delivery()');
    expect((await request.post(`${providerURL}/__test/deliveries`, { data: event })).status()).toBe(200);
    for (const table of ['orders', 'receipts', 'gift_claims', 'gift_deliveries', 'payment_webhook_events']) {
      expect((await database.query(`SELECT * FROM ${table}`)).rowCount).toBe(1);
    }
    expect((await (await recipient.get('/api/gifts/inbox')).json()).gifts.length).toBe(1);
  } finally { await recipient.dispose(); }
});

test('GFT-01 @payments delivery survives API process restart and signed replay', async ({ database, providerURL, webhookSecret, serverClock, playwright }) => {
  let first = await startIsolatedApi(database, providerURL, webhookSecret, serverClock.now());
  let restarted: Awaited<ReturnType<typeof startIsolatedApi>> | undefined;
  let buyer = await playwright.request.newContext({ baseURL: first.url });
  let recipient = await playwright.request.newContext({ baseURL: first.url });
  try {
    await signIn(buyer, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await giftReservation(buyer);
    const payment = await confirmReservationPayment(buyer, providerURL, gift.reservationId);
    const before = (await (await recipient.get('/api/gifts/inbox')).json()).gifts;
    expect(before.length).toBe(1);
    const purchase = (await (await recipient.get('/api/purchases')).json()).purchases[0];
    await Promise.all([buyer.dispose(), recipient.dispose()]);
    const port = Number(new URL(first.url).port);
    await first.stop();
    restarted = await startIsolatedApi(database, providerURL, webhookSecret, serverClock.now(), port);
    buyer = await playwright.request.newContext({ baseURL: restarted.url });
    recipient = await playwright.request.newContext({ baseURL: restarted.url });
    await signIn(recipient, 'player2@dropvault.test');
    const replay = await buyer.post(`${providerURL}/__test/deliveries`, { data: {
      eventId: payment.eventId, providerPaymentId: payment.checkoutId, type: 'succeeded',
    } });
    expect(replay.status()).toBe(200);
    const after = (await (await recipient.get('/api/gifts/inbox')).json()).gifts;
    expect(after.length).toBe(1);
    expect(after[0].claimPath === before[0].claimPath).toBe(true);
    expect(after[0].orderId).toBe(payment.orderId);
    const token = new URL(after[0].claimPath, 'http://localhost').hash.slice('#token='.length);
    const claimed = await recipient.post('/api/gifts/claim', { data: { token } });
    expect(claimed.status()).toBe(200);
    expect(await claimed.json()).toEqual(purchase);
    expect((await database.query('SELECT order_id FROM gift_claims')).rowCount).toBe(1);
    expect((await database.query('SELECT order_id FROM gift_deliveries')).rowCount).toBe(1);
  } finally {
    await Promise.all([buyer.dispose(), recipient.dispose()]);
    if (restarted) await restarted.stop();
    else await first.stop();
  }
});
