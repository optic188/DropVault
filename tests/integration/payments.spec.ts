import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';
import { attachProofStock, readProofStock } from './proof-support.ts';
import type { ProofStock } from './proof-support.ts';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('payment-offer', 'demo-arena', 'Payment offer', 'skin', 1250, 10,
      '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('payment-pool', 'payment-offer', 'pooled', 3)
  `);
});

async function loginAndCheckout(request: APIRequestContext, email = 'player1@dropvault.test') {
  expect((await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } })).status()).toBe(200);
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  expect(hold.status()).toBe(201);
  const reservation = await hold.json();
  const checkout = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'payment-key' },
    data: { reservationId: reservation.reservationId } });
  expect(checkout.status()).toBe(201);
  return { ...reservation, ...(await checkout.json()) } as { reservationId: string; expiresAt: string; checkoutId: string; checkoutUrl: string };
}

test('PAY-01 @payments creates a checkout and opens the separate provider page', async ({ request, providerURL, apiURL }) => {
  const login = await request.post('/api/session', {
    data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' },
  });
  expect(login.status()).toBe(200);
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  expect(hold.status()).toBe(201);
  const { reservationId } = await hold.json();
  const checkout = await request.post('/api/checkouts', {
    headers: { 'Idempotency-Key': 'first-checkout' }, data: { reservationId },
  });
  expect(checkout.status()).toBe(201);
  const result = await checkout.json();
  expect(result).toEqual({ checkoutId: expect.any(String), status: 'in_progress', checkoutUrl: expect.any(String) });
  expect(new URL(result.checkoutUrl).origin).toBe(providerURL);
  const page = await request.get(result.checkoutUrl);
  expect(page.status()).toBe(200);
  expect(await page.text()).toContain('Succeed');
  const read = await request.get(`/api/checkouts/${result.checkoutId}`);
  expect(read.status()).toBe(200);
  expect(await read.json()).toMatchObject({ checkoutId: result.checkoutId, reservationId, status: 'in_progress' });
  await request.post(`${providerURL}/__test/config`, { data: { pauseOutcomes: true } });
  const redirect = await request.post(`${result.checkoutUrl}/outcome`, { form: { action: 'succeed' }, maxRedirects: 0 });
  expect(redirect.status()).toBe(303);
  expect(redirect.headers().location).toBe(`${apiURL}/checkout/${reservationId}`);
  expect(await (await request.get(`/api/checkouts/${result.checkoutId}`)).json()).toMatchObject({ status: 'in_progress' });
  const delivery = await request.post(`${providerURL}/__test/flush`);
  expect(await delivery.json()).toEqual({ statuses: [200] });
  expect(await (await request.get(`/api/checkouts/${result.checkoutId}`)).json()).toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
});

test('PAY-10 @payments missing key and expired reservation do not create a checkout', async ({ request, database, serverClock, providerURL }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId, expiresAt } = await hold.json();
  const missing = await request.post('/api/checkouts', { data: { reservationId } });
  expect(missing.status()).toBe(400);
  expect(await missing.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
  serverClock.set(new Date(expiresAt));
  const expired = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'fresh' }, data: { reservationId } });
  expect(expired.status()).toBe(409);
  expect(await expired.json()).toMatchObject({ error: { code: 'RESERVATION_EXPIRED' } });
  expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(0);
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(0);
});

test('PAY-07 @payments concurrent keys share one checkout without holding the offer lock', async ({ request, providerURL, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId, expiresAt } = await hold.json();
  await database.query("UPDATE offers SET price_minor = 9999 WHERE id = 'payment-offer'");
  await request.post(`${providerURL}/__test/config`, { data: { sessionDelayMs: 1800 } });
  let firstFinished = false;
  const first = request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'first' }, data: { reservationId } })
    .finally(() => { firstFinished = true; });
  await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).sessions.length).toBe(1);
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '400ms'");
    await client.query("SELECT id FROM offers WHERE id = 'payment-offer' FOR UPDATE");
    await client.query('ROLLBACK');
  } finally { client.release(); }
  const replay = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'first' }, data: { reservationId } });
  const otherKey = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'other' }, data: { reservationId } });
  expect(firstFinished).toBe(false);
  expect(replay.status()).toBe(200);
  expect(otherKey.status()).toBe(200);
  const a = await replay.json();
  const b = await otherKey.json();
  expect(a).toEqual({ checkoutId: expect.any(String), status: 'in_progress' });
  expect(b).toEqual(a);
  const original = await first;
  expect(original.status()).toBe(201);
  expect(await original.json()).toMatchObject({ checkoutId: a.checkoutId, status: 'in_progress', checkoutUrl: expect.any(String) });
  const state = await (await request.get(`${providerURL}/__test/state`)).json();
  expect(state.sessions).toHaveLength(1);
  expect(state.sessions[0].amountMinor).toBe(1250);
  expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ expiresAt });
  const another = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const otherReservation = (await another.json()).reservationId;
  const conflict = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'first' }, data: { reservationId: otherReservation } });
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(1);
});

test('PAY-09 @payments the same literal key is scoped to the buyer', async ({ request, playwright, apiURL, providerURL }) => {
  const second = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
    await second.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } });
    const data = { items: [{ stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } }] };
    const reservation1 = (await (await request.post('/api/reservations', { data })).json()).reservationId;
    const reservation2 = (await (await second.post('/api/reservations', { data })).json()).reservationId;
    const [response1, response2] = await Promise.all([
      request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'shared' }, data: { reservationId: reservation1 } }),
      second.post('/api/checkouts', { headers: { 'Idempotency-Key': 'shared' }, data: { reservationId: reservation2 } }),
    ]);
    expect(response1.status()).toBe(201);
    expect(response2.status()).toBe(201);
    const id1 = (await response1.json()).checkoutId;
    const id2 = (await response2.json()).checkoutId;
    expect(id1).not.toBe(id2);
    expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(2);
    expect((await request.get(`/api/checkouts/${id2}`)).status()).toBe(404);
    expect((await second.get(`/api/checkouts/${id1}`)).status()).toBe(404);
  } finally { await second.dispose(); }
});
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';

test('SEC-01 @payments verifies raw signatures before parsing or any state change', async ({ request, database, webhookSecret, providerURL }) => {
  const { checkoutId, reservationId } = await loginAndCheckout(request);
  const valid = JSON.stringify({ eventId: 'secure-event', providerPaymentId: checkoutId, type: 'succeeded' });
  const signature = createHmac('sha256', webhookSecret).update(valid).digest('hex');
  const oversized = ' '.repeat(1_048_577);
  const attempts = [
    { data: '{ malformed', signature: undefined },
    { data: '{ malformed', signature: 'wrong' },
    { data: valid.replace('succeeded', 'failed'), signature },
    { data: oversized, signature: '0'.repeat(64) },
  ];
  for (const attempt of attempts) {
    const response = await request.post('/api/checkouts/webhook', { data: attempt.data, headers: {
      'Content-Type': 'application/json', ...(attempt.signature ? { 'X-Webhook-Signature': attempt.signature } : {}),
    } });
    expect(response.status()).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_WEBHOOK_SIGNATURE' } });
  }
  const signedOversized = await request.post('/api/checkouts/webhook', { data: Buffer.from(oversized), headers: {
    'Content-Type': 'application/json', 'X-Webhook-Signature': createHmac('sha256', webhookSecret).update(oversized).digest('hex'),
  } });
  expect(signedOversized.status()).toBe(400);
  const malformed = '{ malformed';
  const invalidBody = await request.post('/api/checkouts/webhook', { data: Buffer.from(malformed), headers: {
    'Content-Type': 'application/json', 'X-Webhook-Signature': createHmac('sha256', webhookSecret).update(malformed).digest('hex'),
  } });
  expect(invalidBody.status()).toBe(400);
  expect(await invalidBody.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
  expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(0);
  expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(0);
  expect((await database.query('SELECT status FROM checkouts WHERE id = $1', [checkoutId])).rows[0].status).toBe('in_progress');
  expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'active' });
  expect((await (await request.get('/api/offers/payment-offer/stocks')).json()).stocks[0].available).toBe(2);
  const delivery = await request.post(`${providerURL}/__test/deliveries`, { data: {
    eventId: 'secure-event', providerPaymentId: checkoutId, type: 'succeeded',
  } });
  expect(delivery.status()).toBe(200);
  expect(await delivery.json()).toEqual({ received: true });
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
});

async function deliver(request: APIRequestContext, providerURL: string, checkoutId: string, eventId: string, type: 'succeeded' | 'failed') {
  const response = await request.post(`${providerURL}/__test/deliveries`, { data: { eventId, providerPaymentId: checkoutId, type } });
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ received: true });
}

test.describe('PAY-02 automatic expiry', () => {
  test.use({ expiryIntervalMs: 25 });
  test('PAY-02 @payments failure keeps the hold until its original deadline', async ({ request, serverClock, database, apiURL }) => {
    const { checkoutId, reservationId, expiresAt, checkoutUrl } = await loginAndCheckout(request);
    const redirect = await request.post(`${checkoutUrl}/outcome`, { form: { action: 'fail' }, maxRedirects: 0 });
    expect(redirect.status()).toBe(303);
    expect(redirect.headers().location).toBe(`${apiURL}/checkout/${reservationId}`);
    await expect.poll(async () => (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).status).toBe('failed');
    expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'failed' });
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'active', expiresAt });
    expect((await (await request.get('/api/offers/payment-offer/stocks')).json()).stocks[0].available).toBe(2);
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
    serverClock.set(new Date(expiresAt));
    await expect.poll(async () => (await database.query('SELECT status FROM reservations WHERE id=$1', [reservationId])).rows[0].status).toBe('expired');
    expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'expired' });
    const replay = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'payment-key' }, data: { reservationId } });
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ checkoutId, status: 'expired' });
    expect((await (await request.get('/api/offers/payment-offer/stocks')).json()).stocks[0].available).toBe(3);
  });
});

test('PAY-05 PAY-08 @payments failure then timely success confirms once and original key survives expiry', async ({
  request, playwright, apiURL, providerURL, serverClock, database,
}) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const readStock = (label: string) => readProofStock(admin, 'payment-offer', 'payment-pool', label);
  try {
    expect((await admin.post('/api/session', { data: { email: 'admin@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    const { checkoutId, reservationId, expiresAt } = await loginAndCheckout(request);
    expect(await readStock('before-failed')).toMatchObject({ available: 2, reserved: 1, sold: 0 });

    await deliver(request, providerURL, checkoutId, 'failure-then-success-1', 'failed');
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'active', expiresAt });
    expect(await readStock('after-failed')).toMatchObject({ available: 2, reserved: 1, sold: 0 });

    await deliver(request, providerURL, checkoutId, 'failure-then-success-2', 'succeeded');
    const success = await (await request.get(`/api/checkouts/${checkoutId}`)).json();
    expect(success).toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'confirmed', expiresAt });
    expect(await readStock('after-succeeded')).toMatchObject({ available: 2, reserved: 0, sold: 1 });

    serverClock.set(new Date(new Date(expiresAt).getTime() + 30_000));
    await deliver(request, providerURL, checkoutId, 'failure-then-success-2', 'succeeded');
    const replay = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'payment-key' }, data: { reservationId } });
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ checkoutId, status: 'confirmed' });
    const confirmedCheckout = await request.get(`/api/checkouts/${checkoutId}`);
    expect(await confirmedCheckout.json()).toMatchObject({ orderId: success.orderId });
    expect(await readStock('after-replay')).toMatchObject({ available: 2, reserved: 0, sold: 1 });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
    expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(2);
    expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(1);
  } finally { await admin.dispose(); }
});

test('PF-03 @dropvault-proof @payments duplicate success and later failure preserve one sale and receipt', async ({
  request, playwright, apiURL, providerURL, database, serverClock,
}) => {
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const stocks: ProofStock[] = [];
  try {
    expect((await admin.post('/api/session', { data: { email: 'admin@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    stocks.push(await readProofStock(admin, 'payment-offer', 'payment-pool', 'initial'));
    expect(stocks[0]).toMatchObject({ available: 3, reserved: 0, sold: 0 });
    const { checkoutId, reservationId, expiresAt } = await loginAndCheckout(request);
    stocks.push(await readProofStock(admin, 'payment-offer', 'payment-pool', 'held'));
    expect(stocks.at(-1)).toMatchObject({ available: 2, reserved: 1, sold: 0 });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(0);
    for (let delivery = 1; delivery <= 3; delivery++) {
      await deliver(request, providerURL, checkoutId, 'same-success', 'succeeded');
      stocks.push(await readProofStock(admin, 'payment-offer', 'payment-pool', `succeeded-${delivery}`));
      expect(stocks.at(-1)).toMatchObject({ available: 2, reserved: 0, sold: 1 });
      expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
      expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
    }
    await serverClock.set(new Date(new Date(expiresAt).getTime() + 30_000));
    await deliver(request, providerURL, checkoutId, 'late-failure', 'failed');
    stocks.push(await readProofStock(admin, 'payment-offer', 'payment-pool', 'late-failed'));
    expect(stocks.at(-1)).toMatchObject({ available: 2, reserved: 0, sold: 1 });
    expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'confirmed' });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
    expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(2);
    const mock = await (await request.get(`${providerURL}/__test/state`)).json();
    expect(mock.deliveries.map(({ eventId, type, status }: { eventId: string; type: string; status: number }) => ({ eventId, type, status })))
      .toEqual([
        { eventId: 'same-success', type: 'succeeded', status: 200 },
        { eventId: 'same-success', type: 'succeeded', status: 200 },
        { eventId: 'same-success', type: 'succeeded', status: 200 },
        { eventId: 'late-failure', type: 'failed', status: 200 },
      ]);
  } finally {
    await Promise.all([attachProofStock('PF-03', stocks), admin.dispose()]);
  }
});

for (const [label, offset, expected] of [['before', -1, 'confirmed'], ['at', 0, 'expired'], ['after', 1, 'expired']] as const) {
  test(`PAY-04 @payments success ${label} deadline has ${expected} outcome`, async ({ request, providerURL, database, serverClock }) => {
    const { checkoutId, expiresAt } = await loginAndCheckout(request);
    serverClock.set(new Date(new Date(expiresAt).getTime() + offset));
    await deliver(request, providerURL, checkoutId, `boundary-${label}`, 'succeeded');
    const result = await (await request.get(`/api/checkouts/${checkoutId}`)).json();
    expect(result.status).toBe(expected);
    if (expected === 'confirmed') {
      expect(result.orderId).toBeTruthy();
      expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
    } else {
      expect(result.refundStatus).toBe('succeeded');
      expect(result.orderId).toBeUndefined();
      expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
      expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds).toMatchObject([{ providerPaymentId: checkoutId, amountMinor: 1250 }]);
    }
  });
}

test('PAY-04 @payments confirms an active reservation after its offer closes', async ({ request, providerURL, database, serverClock }) => {
  const closesAt = new Date(serverClock.now().getTime() + 1_000);
  await database.query("UPDATE offers SET drop_ends_at = $1 WHERE id = 'payment-offer'", [closesAt]);
  const { checkoutId, reservationId, expiresAt } = await loginAndCheckout(request);

  serverClock.set(new Date(closesAt.getTime() + 1));
  expect(serverClock.now().getTime()).toBeLessThan(Date.parse(expiresAt));
  await deliver(request, providerURL, checkoutId, 'after-offer-close', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json())
    .toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
  expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'confirmed', expiresAt });
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
});

test('PAY-06 @payments late paid hold after resale gets one full refund, preserving B sale', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  await database.query("UPDATE stocks SET stock_quantity = 1 WHERE id = 'payment-pool'");
  const a = await loginAndCheckout(request);
  serverClock.set(new Date(new Date(a.expiresAt).getTime() + 30_000));
  const playerB = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const b = await loginAndCheckout(playerB, 'player2@dropvault.test');
    await deliver(request, providerURL, b.checkoutId, 'b-success', 'succeeded');
    await deliver(request, providerURL, a.checkoutId, 'a-late', 'succeeded');
    await deliver(request, providerURL, a.checkoutId, 'a-late', 'succeeded');
    expect(await (await request.get(`/api/checkouts/${a.checkoutId}`)).json()).toMatchObject({ status: 'expired', refundStatus: 'succeeded' });
    expect(await (await playerB.get(`/api/checkouts/${b.checkoutId}`)).json()).toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
    const state = await (await request.get(`${providerURL}/__test/state`)).json();
    expect(state.refunds).toMatchObject([{ providerPaymentId: a.checkoutId, amountMinor: 1250 }]);
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
    expect((await (await request.get('/api/offers/payment-offer/stocks')).json()).stocks[0].available).toBe(0);
  } finally { await playerB.dispose(); }
});

test('PAY-07 @payments recovers a provider session after its HTTP response is lost', async ({ request, providerURL, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const reservation = await (await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } })).json();
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const first = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'lost' }, data: { reservationId: reservation.reservationId } });
  expect(first.status()).toBe(500);
  expect(await first.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  const checkoutId = (await database.query('SELECT id FROM checkouts')).rows[0].id;
  const replay = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'lost' }, data: { reservationId: reservation.reservationId } });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ checkoutId, status: 'in_progress' });
  await expect.poll(async () => (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).checkoutUrl).toEqual(expect.any(String));
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(1);
});

test('PAY-06 @payments lost refund response stays pending and replay cannot duplicate a full refund', async ({ request, providerURL, database, serverClock }) => {
  const { checkoutId, expiresAt } = await loginAndCheckout(request);
  serverClock.set(new Date(expiresAt));
  await request.post(`${providerURL}/__test/config`, { data: { dropNextRefundResponse: true } });
  await deliver(request, providerURL, checkoutId, 'lost-refund', 'succeeded');
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds)
    .toMatchObject([{ providerPaymentId: checkoutId, amountMinor: 1250 }]);
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'pending' });
  await deliver(request, providerURL, checkoutId, 'lost-refund', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'succeeded' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds).toMatchObject([{ providerPaymentId: checkoutId, amountMinor: 1250 }]);
  expect((await database.query('SELECT provider_payment_id FROM payment_refunds')).rowCount).toBe(1);
});

test('PAY-06 @payments a rejected refund can be retried without misreporting an unknown result', async ({ request, providerURL, serverClock }) => {
  const { checkoutId, expiresAt } = await loginAndCheckout(request);
  serverClock.set(new Date(expiresAt));
  await request.post(`${providerURL}/__test/config`, { data: { rejectNextRefund: true } });
  await deliver(request, providerURL, checkoutId, 'rejected-refund', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'failed' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds).toHaveLength(0);

  await request.post(`${providerURL}/__test/config`, { data: { dropNextRefundResponse: true } });
  await deliver(request, providerURL, checkoutId, 'rejected-refund', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'pending' });
  await deliver(request, providerURL, checkoutId, 'rejected-refund', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'succeeded' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds)
    .toMatchObject([{ providerPaymentId: checkoutId, amountMinor: 1250 }]);
});

test('PAY-06 @payments concurrent refund replays never report failed for an unknown successful refund', async ({ request, providerURL, serverClock }) => {
  const { checkoutId, expiresAt } = await loginAndCheckout(request);
  serverClock.set(new Date(expiresAt));
  await request.post(`${providerURL}/__test/config`, { data: {
    rejectNextRefund: true, refundRejectionDelayMs: 1_000, dropNextRefundResponse: true,
  } });
  const first = deliver(request, providerURL, checkoutId, 'parallel-late-success', 'succeeded');
  await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).refundAttempts).toBe(1);
  const second = deliver(request, providerURL, checkoutId, 'parallel-late-success', 'succeeded');
  await Promise.all([first, second]);

  const state = await (await request.get(`${providerURL}/__test/state`)).json();
  const checkout = await (await request.get(`/api/checkouts/${checkoutId}`)).json();
  expect(state.refunds.length).toBeLessThanOrEqual(1);
  expect(checkout.refundStatus).toBe(state.refunds.length ? 'pending' : 'failed');
  await request.post(`${providerURL}/__test/config`, { data: { refundRejectionDelayMs: 0 } });
  await deliver(request, providerURL, checkoutId, 'parallel-late-success', 'succeeded');
  await deliver(request, providerURL, checkoutId, 'parallel-late-success', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ refundStatus: 'succeeded' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds)
    .toMatchObject([{ providerPaymentId: checkoutId, amountMinor: 1250 }]);
});

test('PAY-05 @payments a second successful payment for one reservation is refunded in full', async ({ request, providerURL, database }) => {
  const { checkoutId: first, reservationId } = await loginAndCheckout(request);
  await deliver(request, providerURL, first, 'first-failed', 'failed');
  const retry = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'new-attempt' }, data: { reservationId } });
  expect(retry.status()).toBe(201);
  const second = (await retry.json()).checkoutId;
  expect(second).not.toBe(first);
  await deliver(request, providerURL, second, 'second-paid', 'succeeded');
  await deliver(request, providerURL, first, 'first-paid', 'succeeded');
  await deliver(request, providerURL, first, 'first-paid', 'succeeded');
  expect(await (await request.get(`/api/checkouts/${second}`)).json()).toMatchObject({ status: 'confirmed', orderId: expect.any(String) });
  expect(await (await request.get(`/api/checkouts/${first}`)).json()).toMatchObject({ refundStatus: 'succeeded' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).refunds).toMatchObject([{ providerPaymentId: first, amountMinor: 1250 }]);
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
  expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
});

test('PAY-07 @payments early webhook during slow provider response has a mapped payment and current status', async ({ request, providerURL }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const { reservationId } = await (await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } })).json();
  await request.post(`${providerURL}/__test/config`, { data: { sessionDelayMs: 1200 } });
  const first = request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'early' }, data: { reservationId } });
  await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).sessions.length).toBe(1);
  const state = await (await request.get(`${providerURL}/__test/state`)).json();
  const checkoutId = state.sessions[0].providerPaymentId;
  await deliver(request, providerURL, checkoutId, 'early-success', 'succeeded');
  expect(await (await first).json()).toMatchObject({ checkoutId, status: 'confirmed' });
});

test('PAY-04 @payments time is checked after waiting for the offer lock', async ({ request, providerURL, database, serverClock }) => {
  const { checkoutId, expiresAt } = await loginAndCheckout(request);
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT id FROM offers WHERE id = 'payment-offer' FOR UPDATE");
    const delivery = deliver(request, providerURL, checkoutId, 'locked-deadline', 'succeeded');
    await expect.poll(async () => (await database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%offers%FOR UPDATE%'")).rows[0].n).toBeGreaterThan(0);
    serverClock.set(new Date(expiresAt));
    await client.query('COMMIT');
    await delivery;
    expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'expired', refundStatus: 'succeeded' });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('PAY-03 @payments Slow redirects to the app and delivers without a browser', async ({ request, providerURL, apiURL, playwright }) => {
  const { checkoutId, reservationId, checkoutUrl } = await loginAndCheckout(request);
  const paymentPage = await playwright.request.newContext();
  try {
    const redirect = await paymentPage.post(`${checkoutUrl}/outcome`, { form: { action: 'slow' }, maxRedirects: 0 });
    expect(redirect.status()).toBe(303);
    expect(redirect.headers().location).toBe(`${apiURL}/checkout/${reservationId}`);
  } finally { await paymentPage.dispose(); }
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'in_progress' });
  await expect.poll(async () => (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).status, { timeout: 6000 }).toBe('confirmed');
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).deliveries).toMatchObject([{ providerPaymentId: checkoutId, type: 'succeeded', status: 200 }]);
});

test('PAY-01 PAY-07 @payments checkout access and validation do not expose or create resources', async ({ request, playwright, apiURL, database }) => {
  const owner = await loginAndCheckout(request);
  const guest = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await admin.post('/api/session', { data: { email: 'admin@dropvault.test', password: 'DropVault-Demo!' } });
    await other.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } });
    for (const [context, status, code] of [[guest, 401, 'UNAUTHENTICATED'], [admin, 403, 'FORBIDDEN']] as const) {
      const post = await context.post('/api/checkouts', { headers: { 'Idempotency-Key': 'x' }, data: { reservationId: owner.reservationId } });
      const get = await context.get(`/api/checkouts/${owner.checkoutId}`);
      expect(post.status()).toBe(status);
      expect(await post.json()).toMatchObject({ error: { code } });
      expect(get.status()).toBe(status);
      expect(await get.json()).toMatchObject({ error: { code } });
    }
    const foreign = await other.post('/api/checkouts', { headers: { 'Idempotency-Key': 'foreign' }, data: { reservationId: owner.reservationId } });
    expect(foreign.status()).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    for (const id of [owner.checkoutId, 'absent']) {
      const response = await other.get(`/api/checkouts/${id}`);
      expect(response.status()).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    for (const data of [{}, { reservationId: 1 }, { reservationId: '' }]) {
      const response = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'invalid' }, data });
      expect(response.status()).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(1);
    expect((await database.query('SELECT key_hash FROM checkout_idempotency_keys')).rowCount).toBe(1);
  } finally { await Promise.all([guest.dispose(), admin.dispose(), other.dispose()]); }
});

test('PAY-04 @payments mixed numbered and pooled confirmation rolls back completely on receipt error', async ({ request, providerURL, database, serverClock }) => {
  await database.query(`INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('payment-numbers', 'payment-offer', 'numbered', 3);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'payment-numbers', generate_series(1, 3)`);
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
    { stockId: 'payment-numbers', selection: { mode: 'serials', serials: [1, 3] } },
  ] } });
  expect(hold.status()).toBe(201);
  const { reservationId, expiresAt } = await hold.json();
  const checkout = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'mixed' }, data: { reservationId } });
  expect(checkout.status()).toBe(201);
  const { checkoutId } = await checkout.json();
  await database.query(`CREATE FUNCTION fail_payment_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected receipt failure'; END $$;
    CREATE TRIGGER fail_payment_receipt BEFORE INSERT ON receipts FOR EACH ROW EXECUTE FUNCTION fail_payment_receipt()`);
  const failed = await request.post(`${providerURL}/__test/deliveries`, { data: {
    eventId: 'mixed-success', providerPaymentId: checkoutId, type: 'succeeded',
  } });
  expect(failed.status()).toBe(500);
  expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'active' });
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'in_progress' });
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
  expect((await database.query('SELECT event_id FROM payment_webhook_events')).rowCount).toBe(0);
  await database.query('DROP TRIGGER fail_payment_receipt ON receipts; DROP FUNCTION fail_payment_receipt()');
  await deliver(request, providerURL, checkoutId, 'mixed-success', 'succeeded');
  serverClock.set(new Date(new Date(expiresAt).getTime() + 1));
  expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'confirmed' });
  const serials = await (await request.get('/api/stocks/payment-numbers/serials')).json();
  expect(serials.serials).toEqual([{ serialNumber: 1, state: 'sold' }, { serialNumber: 2, state: 'free' }, { serialNumber: 3, state: 'sold' }]);
  const stocks = (await (await request.get('/api/offers/payment-offer/stocks')).json()).stocks;
  expect(stocks.find((stock: { id: string }) => stock.id === 'payment-pool').available).toBe(2);
  expect(stocks.find((stock: { id: string }) => stock.id === 'payment-numbers').available).toBe(1);
  expect((await database.query('SELECT id FROM orders')).rowCount).toBe(1);
  expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(1);
});

test('PAY-10 @payments checkout checks reservation expiry after acquiring the offer lock', async ({ request, providerURL, database, serverClock }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const { reservationId, expiresAt } = await (await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } })).json();
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT id FROM offers WHERE id = 'payment-offer' FOR UPDATE");
    const result = request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'locked-expiry' }, data: { reservationId } });
    await expect.poll(async () => (await database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%offers%FOR UPDATE%'")).rows[0].n).toBeGreaterThan(0);
    serverClock.set(new Date(expiresAt));
    await client.query('COMMIT');
    const response = await result;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'RESERVATION_EXPIRED' } });
    expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(0);
    expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(0);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('PAY-07 @payments concurrent same key on different reservations has one winner', async ({ request, providerURL, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const data = { items: [{ stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } }] };
  const first = (await (await request.post('/api/reservations', { data })).json()).reservationId;
  const second = (await (await request.post('/api/reservations', { data })).json()).reservationId;
  const responses = await Promise.all([first, second].map(reservationId => request.post('/api/checkouts', {
    headers: { 'Idempotency-Key': 'same-key-race' }, data: { reservationId },
  })));
  expect(responses.map(response => response.status()).sort()).toEqual([201, 409]);
  const conflict = responses.find(response => response.status() === 409);
  expect(await conflict?.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(1);
  expect((await database.query('SELECT key_hash FROM checkout_idempotency_keys')).rowCount).toBe(1);
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(1);
});

test('PAY-10 @payments expired session is rejected before checkout access', async ({ request, serverClock, database }) => {
  const { checkoutId, reservationId } = await loginAndCheckout(request);
  serverClock.set(new Date('2026-12-08T18:00:00Z'));
  const post = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'expired-session' }, data: { reservationId } });
  const get = await request.get(`/api/checkouts/${checkoutId}`);
  for (const response of [post, get]) {
    expect(response.status()).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  }
  expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(1);
});

test('SEC-01 @payments standalone processes reject missing-strength configured secrets', async () => {
  for (const secret of ['', randomBytes(8).toString('hex')]) {
    for (const entrypoint of ['api/src/server.ts', 'mock-payment/src/server.ts', 'scripts/stack.mjs']) {
      const env: NodeJS.ProcessEnv = { ...process.env, WEBHOOK_SECRET: secret,
        SESSION_SECRET: randomBytes(32).toString('base64url'), DATABASE_URL: 'postgresql://localhost/unused' };
      delete env.DROPVAULT_TEST_DATABASE_URL;
      const result = spawnSync(process.execPath, [entrypoint], { env, encoding: 'utf8' });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('WEBHOOK_SECRET must contain at least 32 characters');
    }
  }
});

test('PAY-07 @payments recovers a lost slow provider response through GET alone', async ({ request, providerURL, database }) => {
  test.setTimeout(30_000);
  expect((await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  expect(hold.status()).toBe(201);
  const { reservationId, expiresAt } = await hold.json();
  await request.post(`${providerURL}/__test/config`, { data: { sessionDelayMs: 5_000, dropNextSessionResponse: true } });
  let firstFinished = false;
  const first = request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'lost-slow' }, data: { reservationId } })
    .finally(() => { firstFinished = true; });
  try {
    await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).sessionAttempts).toBe(1);
    const replay = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'lost-slow' }, data: { reservationId } });
    expect(replay.status()).toBe(200);
    const { checkoutId, status } = await replay.json();
    expect(checkoutId).toEqual(expect.any(String));
    expect(status).toBe('in_progress');
    expect(firstFinished).toBe(false);

    const started = Date.now();
    const initialReads = await Promise.all(Array.from({ length: 12 }, () => request.get(`/api/checkouts/${checkoutId}`)));
    expect(Date.now() - started).toBeLessThan(2_500);
    for (const read of initialReads) {
      expect(read.status()).toBe(200);
      expect(await read.json()).toMatchObject({ checkoutId, status: 'in_progress' });
    }
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({
      sessionAttempts: 1, activeSessionAttempts: 1, maxConcurrentSessionAttempts: 1,
    });
    expect((await first).status()).toBe(500);

    const recoveryStarted = Date.now();
    const recoveryReads = await Promise.all(Array.from({ length: 12 }, () => request.get(`/api/checkouts/${checkoutId}`)));
    expect(Date.now() - recoveryStarted).toBeLessThan(2_500);
    for (const read of recoveryReads) {
      expect(read.status()).toBe(200);
      const body = await read.json();
      expect(body).toMatchObject({ checkoutId, status: 'in_progress' });
      expect(body.checkoutUrl).toBeUndefined();
    }
    await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).sessionAttempts,
      { timeout: 2_000 }).toBe(2);
    await Promise.all(Array.from({ length: 12 }, () => request.get(`/api/checkouts/${checkoutId}`)));
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({
      sessionAttempts: 2, activeSessionAttempts: 1, maxConcurrentSessionAttempts: 1,
    });
    await expect.poll(async () => (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).checkoutUrl,
      { timeout: 8_000 }).toEqual(expect.stringMatching(new RegExp(`^${providerURL}/checkout/`)));
    const state = await (await request.get(`${providerURL}/__test/state`)).json();
    expect(state.sessions).toHaveLength(1);
    expect(state).toMatchObject({ sessionAttempts: 2, activeSessionAttempts: 0, maxConcurrentSessionAttempts: 1 });
    expect((await database.query('SELECT id FROM checkouts')).rowCount).toBe(1);
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ expiresAt });
  } finally { await first; }
});

test('PAY-07 @payments foreign and expired checkout reads never recover a provider session', async ({ request, playwright, apiURL, providerURL, serverClock, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId, expiresAt } = await hold.json();
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const initial = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'private-lost' }, data: { reservationId } });
  expect(initial.status()).toBe(500);
  const checkoutId = (await database.query('SELECT id FROM checkouts')).rows[0].id;
  const other = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await other.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } });
    for (const id of [checkoutId, 'absent']) {
      const read = await other.get(`/api/checkouts/${id}`);
      expect(read.status()).toBe(404);
      expect(await read.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({ sessionAttempts: 1, activeSessionAttempts: 0 });
    serverClock.set(new Date(expiresAt));
    const reads = await Promise.all(Array.from({ length: 6 }, () => request.get(`/api/checkouts/${checkoutId}`)));
    for (const read of reads) {
      expect(read.status()).toBe(200);
      const body = await read.json();
      expect(body).toMatchObject({ checkoutId, status: 'expired' });
      expect(body.checkoutUrl).toBeUndefined();
    }
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({
      sessionAttempts: 1, activeSessionAttempts: 0, maxConcurrentSessionAttempts: 1,
    });
  } finally { await other.dispose(); }
});

test('PAY-07 @payments does not recover an in-progress checkout when another payment confirmed its reservation', async ({ request, providerURL, database }) => {
  const first = await loginAndCheckout(request);
  await deliver(request, providerURL, first.checkoutId, 'older-payment-failed', 'failed');
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const second = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'second-payment' },
    data: { reservationId: first.reservationId } });
  expect(second.status()).toBe(500);
  const checkoutId = (await database.query('SELECT id FROM checkouts WHERE id <> $1', [first.checkoutId])).rows[0].id;
  await deliver(request, providerURL, first.checkoutId, 'older-payment-succeeded', 'succeeded');
  expect(await (await request.get(`/api/reservations/${first.reservationId}`)).json()).toMatchObject({ status: 'confirmed' });
  const before = await (await request.get(`${providerURL}/__test/state`)).json();
  expect(before).toMatchObject({ sessionAttempts: 2, activeSessionAttempts: 0 });
  const reads = await Promise.all(Array.from({ length: 6 }, () => request.get(`/api/checkouts/${checkoutId}`)));
  for (const read of reads) {
    expect(read.status()).toBe(200);
    const body = await read.json();
    expect(body).toMatchObject({ checkoutId, status: 'in_progress' });
    expect(body.checkoutUrl).toBeUndefined();
  }
  expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({ sessionAttempts: 2, activeSessionAttempts: 0 });
});

test('PAY-07 @payments GET checks expiry after waiting for the checkout table lock', async ({ request, providerURL, serverClock, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId, expiresAt } = await hold.json();
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const initial = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'locked-read' }, data: { reservationId } });
  expect(initial.status()).toBe(500);
  const checkoutId = (await database.query('SELECT id FROM checkouts')).rows[0].id;
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE checkouts IN ACCESS EXCLUSIVE MODE');
    const pending = request.get(`/api/checkouts/${checkoutId}`);
    await expect.poll(async () => (await database.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%FROM checkouts AS c%'`)).rows[0].n).toBeGreaterThan(0);
    serverClock.set(new Date(expiresAt));
    await client.query('COMMIT');
    const read = await pending;
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ checkoutId, status: 'expired' });
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({ sessionAttempts: 1, activeSessionAttempts: 0 });
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('PAY-07 @payments GET preserves PostgreSQL microseconds at the reservation deadline', async ({ request, providerURL, serverClock, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId } = await hold.json();
  await database.query('UPDATE reservations SET expires_at = $2::timestamptz WHERE id = $1',
    [reservationId, '2026-12-08T10:07:00.000500Z']);
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const initial = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'precise-read' }, data: { reservationId } });
  expect(initial.status()).toBe(500);
  const checkoutId = (await database.query('SELECT id FROM checkouts')).rows[0].id;
  serverClock.set(new Date('2026-12-08T10:07:00.000Z'));
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'in_progress' });
  await expect.poll(async () => (await (await request.get(`${providerURL}/__test/state`)).json()).sessionAttempts).toBe(2);
  await expect.poll(async () => (await (await request.get(`/api/checkouts/${checkoutId}`)).json()).checkoutUrl).toEqual(expect.any(String));
  serverClock.set(new Date('2026-12-08T10:07:00.001Z'));
  expect(await (await request.get(`/api/checkouts/${checkoutId}`)).json()).toMatchObject({ status: 'expired' });
  expect((await (await request.get(`${providerURL}/__test/state`)).json()).sessions).toHaveLength(1);
});

test('PAY-07 @payments replay checks expiry after waiting for the checkout table lock', async ({ request, providerURL, serverClock, database }) => {
  await request.post('/api/session', { data: { email: 'player1@dropvault.test', password: 'DropVault-Demo!' } });
  const hold = await request.post('/api/reservations', { data: { items: [
    { stockId: 'payment-pool', selection: { mode: 'pooled', quantity: 1 } },
  ] } });
  const { reservationId, expiresAt } = await hold.json();
  await request.post(`${providerURL}/__test/config`, { data: { dropNextSessionResponse: true } });
  const initial = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'locked-replay' }, data: { reservationId } });
  expect(initial.status()).toBe(500);
  const checkoutId = (await database.query('SELECT id FROM checkouts')).rows[0].id;
  await request.post(`${providerURL}/__test/config`, { data: { sessionDelayMs: 4_000 } });
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE checkouts IN ACCESS EXCLUSIVE MODE');
    const pending = request.post('/api/checkouts', { headers: { 'Idempotency-Key': 'locked-replay' }, data: { reservationId } });
    await expect.poll(async () => (await database.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%FROM checkout_idempotency_keys AS k%'`)).rows[0].n).toBeGreaterThan(0);
    serverClock.set(new Date(expiresAt));
    await client.query('COMMIT');
    const replay = await pending;
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ checkoutId, status: 'expired' });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(await (await request.get(`${providerURL}/__test/state`)).json()).toMatchObject({ sessionAttempts: 1, activeSessionAttempts: 0 });
  } finally { await client.query('ROLLBACK'); client.release(); }
});
