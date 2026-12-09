import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { createApp } from '../../api/src/app.ts';
import { createStockEvents } from '../../api/src/offers/stock-events.ts';

const config = process.env.DROPVAULT_RESTART_CONFIG;
const clock = process.env.DROPVAULT_RESTART_CLOCK;
const providerUrl = process.env.DROPVAULT_RESTART_PROVIDER;
const webhookSecret = process.env.DROPVAULT_RESTART_WEBHOOK_SECRET;
if (!config || !clock || !providerUrl || !webhookSecret) throw new Error('Missing isolated API test configuration.');
const pool = new Pool(JSON.parse(config));
const now = () => new Date(clock);
const events = createStockEvents(pool, now);
let origin = '';
const server = createServer(createApp(pool, {
  sessionSecret: randomBytes(32).toString('base64url'), now, stockEvents: events,
  payment: { providerUrl, webhookSecret, apiBaseUrl: () => origin, webBaseUrl: () => origin },
}));
const disconnected = once(process, 'disconnect');
try {
  server.listen(Number(process.env.DROPVAULT_RESTART_PORT ?? 0), '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.send?.(origin);
  await disconnected;
} finally {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  await events.close();
  await pool.end();
}
