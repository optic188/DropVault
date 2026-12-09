import type { APIRequestContext, APIResponse } from '@playwright/test';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

type SerialState = 'free' | 'reserved_by_me' | 'reserved_by_other' | 'sold';
type Serial = { serialNumber: number; state: SerialState };

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('INV-02 INV-07 serial states follow the buyer and expiry and agree with available stock', async ({
  database, request: buyer, playwright, apiURL, serverClock,
}) => {
  const now = serverClock.now();
  const expiresAt = new Date(now.getTime() + 60_000);
  const laterExpiry = new Date(now.getTime() + 180_000);
  const secondBuyer = await playwright.request.newContext({ baseURL: apiURL });

  try {
    await database.query(`
      INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
      VALUES ('serial-offer', 'demo-arena', 'Serial fixture', 'skin', 100, 10,
              '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z');
      INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
      VALUES ('serial-main', 'serial-offer', 'numbered', 8), ('serial-control', 'serial-offer', 'numbered', 2);
      INSERT INTO stock_serials (stock_id, serial_number) VALUES
        ('serial-main', 8), ('serial-main', 5), ('serial-main', 1), ('serial-main', 6),
        ('serial-main', 3), ('serial-main', 7), ('serial-main', 4), ('serial-main', 2),
        ('serial-control', 2), ('serial-control', 1);
    `);
    await database.query(`
      INSERT INTO reservations (id, buyer_id, recipient_id, status, created_at, expires_at, total_minor)
      VALUES
        ('serial-own', 'demo-player-1', NULL, 'active', $1::timestamptz - interval '1 minute', $2, 100),
        ('serial-other', 'demo-player-2', NULL, 'active', $1::timestamptz - interval '1 minute', $2, 100),
        ('serial-gift', 'demo-player-1', 'demo-player-2', 'active', $1::timestamptz - interval '1 minute', $2, 100),
        ('serial-sold', 'demo-player-1', NULL, 'confirmed', $1::timestamptz - interval '10 minutes',
          $1::timestamptz - interval '3 minutes', 100),
        ('serial-elapsed', 'demo-player-1', NULL, 'active', $1::timestamptz - interval '10 minutes',
          $1::timestamptz - interval '3 minutes', 100),
        ('serial-old', 'demo-player-1', NULL, 'expired', $1::timestamptz - interval '10 minutes',
          $1::timestamptz - interval '3 minutes', 100),
        ('serial-release', 'demo-player-2', NULL, 'expired', $1::timestamptz - interval '10 minutes',
          $1::timestamptz - interval '3 minutes', 100),
        ('serial-reused', 'demo-player-2', NULL, 'active', $1::timestamptz - interval '1 minute', $3, 100),
        ('serial-control-hold', 'demo-player-2', NULL, 'active', $1::timestamptz - interval '1 minute', $3, 100)
    `, [now, expiresAt, laterExpiry]);
    await database.query(`
      INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
      VALUES
        ('serial-own', 'serial-main', 'numbered', NULL, 100),
        ('serial-other', 'serial-main', 'numbered', NULL, 100),
        ('serial-gift', 'serial-main', 'numbered', NULL, 100),
        ('serial-sold', 'serial-main', 'numbered', NULL, 100),
        ('serial-elapsed', 'serial-main', 'numbered', NULL, 100),
        ('serial-old', 'serial-main', 'numbered', NULL, 100),
        ('serial-release', 'serial-main', 'numbered', NULL, 100),
        ('serial-reused', 'serial-main', 'numbered', NULL, 100),
        ('serial-control-hold', 'serial-control', 'numbered', NULL, 100);
      INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number, released_at)
      VALUES ('serial-old', 'serial-main', 6, '2026-12-08T09:57:00Z'),
             ('serial-release', 'serial-main', 7, '2026-12-08T09:57:00Z');
      INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
      VALUES ('serial-own', 'serial-main', 2), ('serial-other', 'serial-main', 3),
             ('serial-sold', 'serial-main', 4), ('serial-elapsed', 'serial-main', 5),
             ('serial-reused', 'serial-main', 6), ('serial-gift', 'serial-main', 8),
             ('serial-control-hold', 'serial-control', 1);
      INSERT INTO checkouts (id, reservation_id, buyer_id, status)
      VALUES ('serial-checkout', 'serial-sold', 'demo-player-1', 'confirmed');
      INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
      VALUES ('serial-order', 'serial-sold', 'serial-checkout', 'demo-player-1', '2026-12-08T09:56:00Z');
    `);

    await signIn(buyer, 'player1@dropvault.test');
    await signIn(secondBuyer, 'player2@dropvault.test');

    const buyerStates: SerialState[] = [
      'free', 'reserved_by_me', 'reserved_by_other', 'sold', 'free', 'reserved_by_other', 'free', 'reserved_by_me',
    ];
    const secondBuyerStates: SerialState[] = [
      'free', 'reserved_by_other', 'reserved_by_me', 'sold', 'free', 'reserved_by_me', 'free', 'reserved_by_other',
    ];
    await expectSerials(buyer, 'serial-main', buyerStates);
    await expectSerials(secondBuyer, 'serial-main', secondBuyerStates);
    await expectSerials(buyer, 'serial-control', ['reserved_by_other', 'free']);
    await expectSerials(secondBuyer, 'serial-control', ['reserved_by_me', 'free']);
    await expectAvailability(buyer, 'serial-main', buyerStates);

    serverClock.set(new Date(expiresAt.getTime() - 1));
    await expectSerials(buyer, 'serial-main', buyerStates);
    await expectAvailability(buyer, 'serial-main', buyerStates);

    serverClock.set(expiresAt);
    const expiredBuyerStates: SerialState[] = [
      'free', 'free', 'free', 'sold', 'free', 'reserved_by_other', 'free', 'free',
    ];
    const expiredSecondBuyerStates: SerialState[] = [
      'free', 'free', 'free', 'sold', 'free', 'reserved_by_me', 'free', 'free',
    ];
    await expectSerials(buyer, 'serial-main', expiredBuyerStates);
    await expectSerials(secondBuyer, 'serial-main', expiredSecondBuyerStates);
    await expectAvailability(buyer, 'serial-main', expiredBuyerStates);
  } finally {
    await secondBuyer.dispose();
  }
});

test('INV-02 an unknown stock and a pooled stock both return NOT_FOUND', async ({ request }) => {
  await signIn(request, 'player1@dropvault.test');

  const unknown = await request.get('/api/stocks/serial-unknown/serials');
  const pooled = await request.get('/api/stocks/demo-offer-001-pooled/serials');
  await expectError(unknown, 404, 'NOT_FOUND');
  await expectError(pooled, 404, 'NOT_FOUND');
  expect(await pooled.json()).toEqual(await unknown.json());
  await expectError(await request.get('/api/stocks/%00/serials'), 400, 'VALIDATION_ERROR');
});

test('CAT-06 only a player may read serials, before checking the stock', async ({ request: guest, playwright, apiURL }) => {
  const player = await playwright.request.newContext({ baseURL: apiURL });
  const admin = await playwright.request.newContext({ baseURL: apiURL });
  try {
    await signIn(player, 'player1@dropvault.test');
    await signIn(admin, 'admin@dropvault.test');
    await expectSerials(player, 'demo-offer-001-numbered', Array<SerialState>(10).fill('free'));

    for (const stockId of ['demo-offer-001-numbered', 'demo-offer-001-pooled', 'serial-unknown']) {
      await expectError(await guest.get(`/api/stocks/${stockId}/serials`), 401, 'UNAUTHENTICATED');
      await expectError(await admin.get(`/api/stocks/${stockId}/serials`), 403, 'FORBIDDEN');
    }
  } finally {
    await player.dispose();
    await admin.dispose();
  }
});

async function signIn(request: APIRequestContext, email: string) {
  const response = await request.post('/api/session', { data: { email, password: 'DropVault-Demo!' } });
  expect(response.status()).toBe(200);
}

async function expectSerials(request: APIRequestContext, stockId: string, states: SerialState[]) {
  const response = await request.get(`/api/stocks/${stockId}/serials`);
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  const serials: Serial[] = states.map((state, index) => ({ serialNumber: index + 1, state }));
  expect(await response.json()).toEqual({ stockId, serials });
}

async function expectAvailability(request: APIRequestContext, stockId: string, states: SerialState[]) {
  const response = await request.get('/api/offers/serial-offer/stocks');
  expect(response.status()).toBe(200);
  const { stocks }: { stocks: { id: string; available: number }[] } = await response.json();
  expect(stocks.find(stock => stock.id === stockId)?.available).toBe(states.filter(state => state === 'free').length);
}

async function expectError(response: APIResponse, status: number, code: string) {
  expect(response.status()).toBe(status);
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
}
