import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../../api/src/app.ts';
import { createStockEvents } from '../../../api/src/offers/stock-events.ts';
import { startReservationExpiry } from '../../../api/src/reservations/expiry.ts';
import { test as base } from './fixtures.ts';

interface WebOrigin { value: string }
interface WebhookControl {
  url: string;
  target: string;
  hold: () => void;
  release: () => void;
  pending: () => number;
}

export const test = base.extend<{ webOrigin: WebOrigin; webhookControl: WebhookControl }>({
  webOrigin: async ({}, use) => { await use({ value: '' }); },
  webhookControl: async ({}, use) => {
    let pending = 0;
    let release = () => {};
    let gate = Promise.resolve();
    const control: WebhookControl = {
      url: '', target: '',
      hold: () => { gate = new Promise<void>(resolve => { release = resolve; }); },
      release: () => { release(); gate = Promise.resolve(); },
      pending: () => pending,
    };
    const server = createServer((incoming, outgoing) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        pending += 1;
        await gate;
        pending -= 1;
        if (outgoing.destroyed) return;
        const target = new URL(control.target);
        const upstream = request({
          hostname: target.hostname, port: target.port, path: incoming.url, method: incoming.method,
          headers: { ...incoming.headers, host: target.host },
        }, response => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        });
        upstream.once('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
        outgoing.once('close', () => upstream.destroy());
        upstream.end(Buffer.concat(chunks));
      })();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    control.url = `http://127.0.0.1:${port}`;
    try { await use(control); } finally {
      control.release();
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
  apiURL: async ({ database, serverClock, reservationTtlSeconds, expiryIntervalMs, providerURL, webhookSecret, webOrigin, webhookControl }, use) => {
    const stockEvents = createStockEvents(database, serverClock.now);
    const expiry = expiryIntervalMs === undefined ? undefined : startReservationExpiry(database, stockEvents, serverClock.now, expiryIntervalMs);
    const server = createServer(createApp(database, {
      sessionSecret: randomBytes(32).toString('base64url'), now: serverClock.now, reservationTtlSeconds, stockEvents,
      payment: { providerUrl: providerURL, webhookSecret, apiBaseUrl: () => webhookControl.url, webBaseUrl: () => webOrigin.value },
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    webhookControl.target = url;
    try { await use(url); } finally {
      webhookControl.release();
      await expiry?.stop();
      await stockEvents.close();
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
  baseURL: async ({ baseURL, webOrigin }, use) => {
    webOrigin.value = baseURL!;
    await use(baseURL);
  },
});

export { expect } from '@playwright/test';
