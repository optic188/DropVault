import type { APIRequestContext } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { confirmReservationPayment, expect, test } from '../fixtures.ts';
import { attachProofStock, readProofStock } from './proof-support.ts';
import type { ProofStock } from './proof-support.ts';

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('PF-01 @dropvault-proof races 500 reserve-and-pay attempts for 50 pooled units', async ({
  playwright, apiURL, providerURL, database,
}) => {
  test.setTimeout(300_000);
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('proof-race-offer', 'demo-arena', 'Proof stock race', 'skin', 100, 10,
      '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('proof-race-pool', 'proof-race-offer', 'pooled', 50);
    INSERT INTO users (id, email, password_hash, role)
    SELECT 'proof-buyer-' || n, 'proof-buyer-' || n || '@dropvault.test', password_hash, 'player'
    FROM users CROSS JOIN generate_series(1, 50) AS n WHERE users.id = 'demo-player-1'
  `);
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const actors = await Promise.all(Array.from({ length: 50 }, () => playwright.request.newContext({ baseURL: apiURL })));
  const stocks: ProofStock[] = [];
  try {
    await Promise.all([signIn(admin, 'admin@dropvault.test'), ...actors.map((actor, index) => (
      signIn(actor, `proof-buyer-${index + 1}@dropvault.test`)
    ))]);
    stocks.push(await readProofStock(admin, 'proof-race-offer', 'proof-race-pool', 'initial'));
    expect(stocks[0]).toMatchObject({ available: 50, reserved: 0, sold: 0 });
    const operations = Array.from({ length: 500 }, (_, index) => async () => {
      const actor = actors[index % actors.length];
      const response = await actor.post('/api/reservations', { data: pooled('proof-race-pool') });
      if (response.status() === 409) {
        expect(await response.json()).toMatchObject({ error: { code: 'STOCK_UNAVAILABLE' } });
        return { accepted: false } as const;
      }
      expect(response.status(), `attempt ${index} unexpected reservation status`).toBe(201);
      const { reservationId } = await response.json() as { reservationId: string };
      stocks.push(await readProofStock(admin, 'proof-race-offer', 'proof-race-pool', `hold-${index}`));
      const { orderId, checkoutId } = await confirmReservationPayment(actor, providerURL, reservationId);
      stocks.push(await readProofStock(admin, 'proof-race-offer', 'proof-race-pool', `sold-${index}`));
      return { accepted: true, reservationId, checkoutId, orderId } as const;
    });
    expect(operations).toHaveLength(500);
    const outcomes = await simultaneously(operations);
    const successes = outcomes.filter(outcome => outcome.accepted);
    expect(successes).toHaveLength(50);
    expect(outcomes.filter(outcome => !outcome.accepted)).toHaveLength(450);
    expect(new Set(successes.map(outcome => outcome.orderId)).size).toBe(50);
    expect(new Set(successes.map(outcome => outcome.checkoutId)).size).toBe(50);
    expect(stocks).toHaveLength(101);
    stocks.push(await readProofStock(admin, 'proof-race-offer', 'proof-race-pool', 'final'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 0, sold: 50 });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(50);
    expect((await database.query('SELECT id FROM receipts')).rowCount).toBe(50);
    expect((await database.query("SELECT event_id FROM payment_webhook_events WHERE event_type = 'succeeded'")).rowCount).toBe(50);
    const confirmed = await database.query(`
      SELECT count(*)::int AS count FROM orders
      JOIN checkouts ON checkouts.id = orders.checkout_id
      JOIN reservations ON reservations.id = orders.reservation_id
      WHERE checkouts.status = 'confirmed' AND reservations.status = 'confirmed'
    `);
    expect(confirmed.rows).toEqual([{ count: 50 }]);
  } finally {
    await Promise.all([attachProofStock('PF-01', stocks), admin.dispose(), ...actors.map(actor => actor.dispose())]);
  }
});

test('PF-02 @dropvault-proof races one serial and a separate player quota', async ({
  request, playwright, apiURL, providerURL, database,
}) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('proof-serial-offer', 'demo-arena', 'Proof serial', 'skin', 100, 2,
             '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z'),
           ('proof-quota-offer', 'demo-arena', 'Proof quota', 'skin', 100, 2,
             '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('proof-serial', 'proof-serial-offer', 'numbered', 1), ('proof-quota-pool', 'proof-quota-offer', 'pooled', 10);
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('proof-serial', 1)
  `);
  const other = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const stocks: ProofStock[] = [];
  try {
    await Promise.all([signIn(request), signIn(other, 'player2@dropvault.test'), signIn(admin, 'admin@dropvault.test')]);
    stocks.push(await readProofStock(admin, 'proof-serial-offer', 'proof-serial', 'serial-initial'));
    expect(stocks[0]).toMatchObject({ available: 1, reserved: 0, sold: 0 });
    const actors = [request, other];
    const serialResults = await simultaneously(actors.map(actor => () => actor.post('/api/reservations', { data: {
      items: [{ stockId: 'proof-serial', selection: { mode: 'serials', serials: [1] } }],
    } })));
    expect(serialResults.map(response => response.status()).sort()).toEqual([201, 409]);
    const loser = serialResults.find(response => response.status() === 409)!;
    expect(await loser.json()).toMatchObject({ error: { code: 'STOCK_UNAVAILABLE' } });
    const winnerIndex = serialResults.findIndex(response => response.status() === 201);
    const serialReservation = (await serialResults[winnerIndex].json()).reservationId as string;
    stocks.push(await readProofStock(admin, 'proof-serial-offer', 'proof-serial', 'serial-held'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 1, sold: 0 });
    await confirmReservationPayment(actors[winnerIndex], providerURL, serialReservation);
    stocks.push(await readProofStock(admin, 'proof-serial-offer', 'proof-serial', 'serial-sold'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 0, sold: 1 });
    const serialSales = await database.query(`
      SELECT ris.serial_number FROM orders
      JOIN reservation_item_serials ris ON ris.reservation_id = orders.reservation_id
      WHERE ris.stock_id = 'proof-serial'
    `);
    expect(serialSales.rows).toEqual([{ serial_number: 1 }]);

    stocks.push(await readProofStock(admin, 'proof-quota-offer', 'proof-quota-pool', 'quota-initial'));
    expect(stocks.at(-1)).toMatchObject({ available: 10, reserved: 0, sold: 0 });
    const quotaResults = await simultaneously(Array.from({ length: 20 }, () => (
      () => request.post('/api/reservations', { data: pooled('proof-quota-pool') })
    )));
    expect(quotaResults.filter(response => response.status() === 201)).toHaveLength(2);
    expect(quotaResults.filter(response => response.status() === 409)).toHaveLength(18);
    for (const response of quotaResults.filter(item => item.status() === 409)) {
      expect(await response.json()).toMatchObject({ error: { code: 'PURCHASE_LIMIT_REACHED' } });
    }
    const holds = await Promise.all(quotaResults.filter(response => response.status() === 201).map(response => response.json()));
    expect(new Set(holds.map(hold => hold.reservationId)).size).toBe(2);
    stocks.push(await readProofStock(admin, 'proof-quota-offer', 'proof-quota-pool', 'quota-held'));
    expect(stocks.at(-1)).toMatchObject({ available: 8, reserved: 2, sold: 0 });
    await Promise.all(holds.map(hold => confirmReservationPayment(request, providerURL, hold.reservationId)));
    stocks.push(await readProofStock(admin, 'proof-quota-offer', 'proof-quota-pool', 'quota-sold'));
    expect(stocks.at(-1)).toMatchObject({ available: 8, reserved: 0, sold: 2 });
    const quotaSales = await database.query(`
      SELECT reservations.buyer_id, count(*)::int AS count FROM orders
      JOIN reservations ON reservations.id = orders.reservation_id
      JOIN reservation_items ON reservation_items.reservation_id = orders.reservation_id
      WHERE reservation_items.stock_id = 'proof-quota-pool'
      GROUP BY reservations.buyer_id
    `);
    expect(quotaSales.rows).toEqual([{ buyer_id: 'demo-player-1', count: 2 }]);
  } finally {
    await Promise.all([attachProofStock('PF-02', stocks), other.dispose(), admin.dispose()]);
  }
});

test('PF-04 @dropvault-proof expires an unpaid hold exactly at the deadline and reallocates it', async ({
  request, playwright, apiURL, database, serverClock,
}) => {
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('proof-expiry-offer', 'demo-arena', 'Proof expiry', 'skin', 100, 2,
      '2026-12-08T09:00:00Z', '2026-12-08T11:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('proof-expiry-pool', 'proof-expiry-offer', 'pooled', 1)
  `);
  const other = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  const stocks: ProofStock[] = [];
  try {
    await Promise.all([signIn(request), signIn(other, 'player2@dropvault.test'), signIn(admin, 'admin@dropvault.test')]);
    stocks.push(await readProofStock(admin, 'proof-expiry-offer', 'proof-expiry-pool', 'initial'));
    expect(stocks[0]).toMatchObject({ available: 1, reserved: 0, sold: 0 });
    const first = await request.post('/api/reservations', { data: pooled('proof-expiry-pool') });
    expect(first.status()).toBe(201);
    const { reservationId, expiresAt } = await first.json();
    stocks.push(await readProofStock(admin, 'proof-expiry-offer', 'proof-expiry-pool', 'held'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 1, sold: 0 });
    await serverClock.set(new Date(new Date(expiresAt).getTime() - 1));
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'active', expiresAt });
    stocks.push(await readProofStock(admin, 'proof-expiry-offer', 'proof-expiry-pool', 'before-expiry'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 1, sold: 0 });
    await serverClock.set(new Date(expiresAt));
    expect(await (await request.get(`/api/reservations/${reservationId}`)).json()).toMatchObject({ status: 'expired', expiresAt });
    stocks.push(await readProofStock(admin, 'proof-expiry-offer', 'proof-expiry-pool', 'at-expiry'));
    expect(stocks.at(-1)).toMatchObject({ available: 1, reserved: 0, sold: 0 });
    const second = await other.post('/api/reservations', { data: pooled('proof-expiry-pool') });
    expect(second.status()).toBe(201);
    expect((await second.json()).reservationId).not.toBe(reservationId);
    stocks.push(await readProofStock(admin, 'proof-expiry-offer', 'proof-expiry-pool', 'reallocated'));
    expect(stocks.at(-1)).toMatchObject({ available: 0, reserved: 1, sold: 0 });
    expect((await database.query('SELECT id FROM orders')).rowCount).toBe(0);
  } finally {
    await Promise.all([attachProofStock('PF-04', stocks), other.dispose(), admin.dispose()]);
  }
});

async function signIn(request: APIRequestContext, email = 'player1@dropvault.test') {
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}

function pooled(stockId: string) {
  return { items: [{ stockId, selection: { mode: 'pooled', quantity: 1 } }] };
}

async function simultaneously<T>(operations: (() => Promise<T>)[]) {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const results = operations.map(async operation => { await barrier; return operation(); });
  release();
  return Promise.all(results);
}
