import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test as base } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { createApp as createApiApp } from '../api/src/app.ts';
import { applyMigrations } from '../api/src/db/migrate.ts';
import { createStockEvents } from '../api/src/offers/stock-events.ts';
import { startReservationExpiry } from '../api/src/reservations/expiry.ts';
import type { startPostgres } from '../api/tests/postgres-fixture.ts';
import { createProofClock, startProofApi, startProofProvider } from './proof-runtime.ts';

type TestPostgres = Awaited<ReturnType<typeof startPostgres>>;

type IntegrationFixtures = {
  database: TestPostgres['pool'];
  apiURL: string;
  providerURL: string;
  webhookSecret: string;
  reservationTtlSeconds: number;
  expiryIntervalMs: number | undefined;
  serverClock: ReturnType<typeof createProofClock>;
};

export const test = base.extend<IntegrationFixtures, { postgres: TestPostgres }>({
  reservationTtlSeconds: [420, { option: true }],
  expiryIntervalMs: [undefined, { option: true }],
  postgres: [async ({}, use) => {
    const { connectTestPostgres, startPostgres } = await import('../api/tests/postgres-fixture.ts');
    const url = process.env.DROPVAULT_TEST_DATABASE_URL;
    const postgres = url ? connectTestPostgres(url) : await startPostgres();
    try {
      await use(postgres);
    } finally {
      await postgres.close();
    }
  }, { scope: 'worker', timeout: 60_000 }],

  database: [async ({ postgres }, use) => {
    const database = await postgres.createDatabase();
    try {
      await applyMigrations(database.pool);
      await use(database.pool);
    } finally {
      await database.close();
    }
  }, { timeout: 60_000 }],

  apiURL: async ({ database, serverClock, reservationTtlSeconds, expiryIntervalMs, providerURL, webhookSecret }, use) => {
    if (process.env.DROPVAULT_PROOF_RUNTIME === '1') {
      const api = await startProofApi(database, serverClock, providerURL, webhookSecret, reservationTtlSeconds);
      try { await use(api.url); } finally { await api.stop(); }
      return;
    }
    const sessionSecret = randomBytes(32).toString('base64url');
    const stockEvents = createStockEvents(database, serverClock.now);
    const expiry = expiryIntervalMs === undefined ? undefined : startReservationExpiry(database, stockEvents, serverClock.now, expiryIntervalMs);
    let publicUrl = '';
    const app = createApiApp(database, { sessionSecret, now: serverClock.now, reservationTtlSeconds, stockEvents,
      payment: { providerUrl: providerURL, webhookSecret, apiBaseUrl: () => publicUrl, webBaseUrl: () => publicUrl } });
    await serve(app, async url => { publicUrl = url; await use(url); }, async () => {
      await expiry?.stop();
      await stockEvents.close();
    });
  },

  baseURL: async ({ apiURL }, use) => {
    await use(apiURL);
  },

  providerURL: async ({ webhookSecret }, use) => {
    if (process.env.DROPVAULT_PROOF_RUNTIME === '1') {
      const provider = await startProofProvider(webhookSecret);
      try { await use(provider.url); } finally { await provider.stop(); }
      return;
    }
    const env: NodeJS.ProcessEnv = { ...process.env, WEBHOOK_SECRET: webhookSecret };
    delete env.DATABASE_URL;
    delete env.DROPVAULT_TEST_DATABASE_URL;
    delete env.SESSION_SECRET;
    const child = fork(new URL('./provider-process.ts', import.meta.url), { execArgv: [], env });
    const exited = once(child, 'exit');

    try {
      const [url] = await Promise.race([
        once(child, 'message') as Promise<[string]>,
        exited.then(([code, signal]) => {
          throw new Error(`Mock payment provider exited before readiness (${signal ?? code}).`);
        }),
      ]);
      await use(url);
    } finally {
      if (child.connected) child.disconnect();
      await exited;
    }
  },

  webhookSecret: async ({}, use) => { await use(randomBytes(32).toString('base64url')); },

  serverClock: async ({}, use) => {
    await use(createProofClock());
  },
});

export { expect } from '@playwright/test';

// Used by both API and browser scenarios: the provider signs and delivers over HTTP.
export async function confirmReservationPayment(
  request: APIRequestContext, providerURL: string, reservationId: string,
  options: { idempotencyKey?: string; eventId?: string } = {},
) {
  const checkout = await request.post('/api/checkouts', { headers: { 'Idempotency-Key': options.idempotencyKey ?? randomUUID() },
    data: { reservationId } });
  if (![200, 201].includes(checkout.status())) throw new Error(`Could not create checkout (${checkout.status()}).`);
  const { checkoutId } = await checkout.json() as { checkoutId: string };
  const eventId = options.eventId ?? randomUUID();
  const delivered = await request.post(`${providerURL}/__test/deliveries`, { data: {
    eventId, providerPaymentId: checkoutId, type: 'succeeded',
  } });
  if (delivered.status() !== 200) throw new Error(`Could not deliver payment event (${delivered.status()}).`);
  const status = await request.get(`/api/checkouts/${checkoutId}`);
  if (status.status() !== 200) throw new Error(`Could not read checkout (${status.status()}).`);
  const { orderId } = await status.json() as { orderId: string };
  if (!orderId) throw new Error('Payment did not confirm an order.');
  return { checkoutId, orderId, eventId };
}

async function serve(app: RequestListener, use: (url: string) => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    await use(`http://127.0.0.1:${port}`);
  } finally {
    await cleanup();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
