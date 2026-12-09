import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { APIRequestContext } from '@playwright/test';
import { createApp } from '../../api/src/app.ts';
import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

const opening = '2026-12-08T10:00:00.500Z';

test('CAT-04 returns catalog server time consistent with state and stock at opening', async ({ database, request, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    UPDATE offers SET drop_opens_at = $1::timestamptz,
      drop_ends_at = $1::timestamptz + interval '1 hour' WHERE id = 'demo-offer-001'
  `, [opening]);
  await database.query(`
    INSERT INTO reservations (id, buyer_id, status, created_at, expires_at, total_minor)
    VALUES ('clock-hold', 'demo-player-2', 'active', $1::timestamptz - interval '1 minute', $1, 299)
  `, [opening]);
  await database.query(`
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('clock-hold', 'demo-offer-001-pooled', 'pooled', 1, 299)
  `);

  serverClock.set(new Date('2026-12-08T10:00:00.499Z'));
  await signIn(request);
  for (const [state, expectedTime, remainingStock] of [
    ['upcoming', '2026-12-08T10:00:00.499Z', 59],
    ['live', opening, 60],
  ] as const) {
    serverClock.set(new Date(expectedTime));
    for (const query of ['', `?q=Ember%20Keep%20Starter%20Credits&state=${state}`]) {
      const response = await request.get(`/api/offers${query}`);
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toBe('no-store');
      expect(response.headers()['x-dropvault-server-time']).toBe(expectedTime);
      const body = await response.json() as { offers: { id: string; state: string; remainingStock: number }[] };
      expect(Object.keys(body)).toEqual(['offers']);
      expect(body.offers.find(offer => offer.id === 'demo-offer-001')).toMatchObject({ state, remainingStock });
      if (query) expect(body.offers.map(offer => offer.id)).toEqual(['demo-offer-001']);
    }
  }
  const empty = await request.get('/api/offers?q=Ember%20Keep%20Starter%20Credits&state=ended');
  expect(empty.status()).toBe(200);
  expect(empty.headers()['x-dropvault-server-time']).toBe(opening);
  expect(await empty.json()).toEqual({ offers: [] });
});

test('CAT-04 samples the catalog clock once only after all filter validation', async ({ database, playwright }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    UPDATE offers SET drop_opens_at = $1::timestamptz,
      drop_ends_at = $1::timestamptz + interval '1 hour' WHERE id = 'demo-offer-001'
  `, [opening]);
  let timestamp = new Date(opening).getTime() - 10_000;
  let reads = 0;
  const app = createApp(database, {
    sessionSecret: randomBytes(32).toString('base64url'),
    now: () => { reads++; return new Date(timestamp++); },
  });
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await playwright.request.newContext({ baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  try {
    await signIn(context);
    for (const [state, expectedTime] of [
      ['upcoming', '2026-12-08T10:00:00.499Z'],
      ['live', opening],
    ] as const) {
      timestamp = new Date(expectedTime).getTime() - 1;
      reads = 0;
      const response = await context.get(`/api/offers?q=Ember%20Keep%20Starter%20Credits&state=${state}`);
      expect(response.status()).toBe(200);
      // One clock read verifies the session; the other is the catalog snapshot.
      expect(reads).toBe(2);
      expect(response.headers()['x-dropvault-server-time']).toBe(expectedTime);
      expect((await response.json()).offers).toMatchObject([{ id: 'demo-offer-001', state, remainingStock: 60 }]);
    }

    const invalidFilters: Record<string, string>[] = [
      { dropOpensAtFrom: '2026-12-09T00:00:00Z', dropOpensAtTo: '2026-12-08T00:00:00Z' },
      { dropOpensAtFrom: '2026-12-08T10:00:00+16:00' },
      { dropOpensAtTo: '+999999-01-01T00:00:00Z' },
    ];
    for (const params of invalidFilters) {
      reads = 0;
      const response = await context.get(`/api/offers?${new URLSearchParams(params)}`);
      expect.soft(response.status()).toBe(400);
      expect.soft((await response.json()).error.code).toBe('VALIDATION_ERROR');
      expect.soft(response.headers()['cache-control']).toBe('no-store');
      // Invalid filters require the session read, but must not sample catalog time.
      expect.soft(reads).toBe(1);
    }
  } finally {
    await context.dispose();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

async function signIn(request: APIRequestContext) {
  const response = await request.post('/api/session', { data: {
    email: 'player1@dropvault.test', password: 'DropVault-Demo!',
  } });
  expect(response.status()).toBe(200);
}
