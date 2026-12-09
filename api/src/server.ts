import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { z } from 'zod';
import { createApp } from './app.ts';
import { startLocalPostgres } from './db/local.ts';
import { applyMigrations } from './db/migrate.ts';
import { createPool } from './db/pool.ts';
import { createStockEvents } from './offers/stock-events.ts';
import { startReservationExpiry } from './reservations/expiry.ts';

const port = z.coerce.number().int().min(1).max(65535).default(3000).parse(process.env.PORT);
const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ });
const useLocalDatabase = process.argv.includes('--local-db');
const seedDemo = z.enum(['0', '1']).default(useLocalDatabase ? '1' : '0').parse(process.env.DROPVAULT_SEED_DEMO) === '1';
const reservationTtlSeconds = z.coerce.number().int().positive().max(2_147_483_647).default(420)
  .parse(process.env.DROPVAULT_RESERVATION_TTL_SECONDS);
const sessionSecret = process.env.SESSION_SECRET ?? (useLocalDatabase ? randomBytes(32).toString('base64url') : '');
if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
const webhookSecret = process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('base64url');
if (webhookSecret.length < 32) throw new Error('WEBHOOK_SECRET must contain at least 32 characters.');

const local = useLocalDatabase ? await startLocalPostgres() : undefined;
const pool = createPool(local?.connectionString ?? databaseUrl.parse(process.env.DATABASE_URL));
const now = () => new Date();
const stockEvents = createStockEvents(pool, now);
const server = createServer(createApp(pool, {
  sessionSecret,
  secureCookies: process.env.NODE_ENV === 'production',
  webDirectory: process.env.DROPVAULT_WEB_DIR,
  reservationTtlSeconds,
  now,
  stockEvents,
  payment: {
    providerUrl: process.env.DROPVAULT_PROVIDER_URL ?? 'http://127.0.0.1:3001',
    webhookSecret,
    apiBaseUrl: () => process.env.DROPVAULT_API_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
    webBaseUrl: () => process.env.DROPVAULT_FRONTEND_URL ?? `http://127.0.0.1:${port}`,
  },
}));
let expiry: ReturnType<typeof startReservationExpiry> | undefined;
let eventsClosing: Promise<void> | undefined;
const shutdown = () => {
  server.close();
  eventsClosing ??= stockEvents.close();
};

try {
  await applyMigrations(pool, { seedDemo });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  expiry = startReservationExpiry(pool, stockEvents, now);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`DropVault API: http://127.0.0.1:${port}/api`);
  await once(server, 'close');
} finally {
  await expiry?.stop();
  await (eventsClosing ?? stockEvents.close());
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  try {
    await pool.end();
  } finally {
    await local?.stop();
  }
}
