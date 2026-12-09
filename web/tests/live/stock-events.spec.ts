import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Locator, Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const offerA = 'demo-offer-001';
const offerB = 'demo-offer-002';
const pooledA = `${offerA}-pooled`;
const numberedA = `${offerA}-numbered`;
const pooledB = `${offerB}-pooled`;

type ObservedEvent = { type: string; data: { offerId: string; stockId?: string; available?: number; stocks?: { stockId: string; available: number }[] } };
type ObservedStream = { url: string; closed: boolean; errors: number; events: ObservedEvent[] };

test.use({ expiryIntervalMs: 100 });

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    UPDATE offers SET drop_opens_at = '2026-12-08T09:00:00Z', drop_ends_at = '2026-12-09T10:00:00Z'
    WHERE id = ANY($1::text[])
  `, [[offerA, offerB]]);
});

test('INV-08 receives an initial stock snapshot on the offer page', async ({ page }) => {
  await observeStreams(page);
  const requests: string[] = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerA}`);
  await expect(available(page, pooledA)).toHaveText('50');
  await expect.poll(() => requests.filter(path => path === `/api/offers/${offerA}/stock-events`).length).toBe(1);
  await expect.poll(() => events(page, 'stock.snapshot')).toEqual([{
    type: 'stock.snapshot', data: { offerId: offerA, stocks: [
      { stockId: numberedA, available: 10 }, { stockId: pooledA, available: 50 },
    ] },
  }]);
});

test('INV-08 INV-09 updates both players through expiry and keeps other offers isolated', async ({ browser, baseURL, database, page, serverClock }) => {
  const thirdPlayerEmail = 'third@dropvault.test';
  await database.query(`
    INSERT INTO users (id, email, password_hash, role)
    SELECT 'stream-third', $1, password_hash, 'player' FROM users WHERE id = 'demo-player-1'
  `, [thirdPlayerEmail]);
  const second = await browser.newContext({ baseURL });
  const third = await browser.newContext({ baseURL });
  try {
    const otherPlayer = await second.newPage();
    const otherOffer = await third.newPage();
    for (const actor of [page, otherPlayer, otherOffer]) await observeStreams(actor);
    await signIn(page, 'player1@dropvault.test');
    await signIn(otherPlayer, 'player2@dropvault.test');
    await signIn(otherOffer, thirdPlayerEmail);
    await Promise.all([
      page.goto(`/offers/${offerA}`), otherPlayer.goto(`/offers/${offerA}`), otherOffer.goto(`/offers/${offerB}`),
    ]);
    for (const actor of [page, otherPlayer]) {
      await expect(available(actor, pooledA)).toHaveText('50');
      await expect.poll(() => events(actor, 'stock.snapshot')).toEqual([{
        type: 'stock.snapshot', data: { offerId: offerA, stocks: [
          { stockId: numberedA, available: 10 }, { stockId: pooledA, available: 50 },
        ] },
      }]);
    }
    await expect(available(otherOffer, pooledB)).toHaveText('50');
    await expect.poll(() => events(otherOffer, 'stock.snapshot')).toEqual([{
      type: 'stock.snapshot', data: { offerId: offerB, stocks: [
        { stockId: `${offerB}-numbered`, available: 10 }, { stockId: pooledB, available: 50 },
      ] },
    }]);
    // Draft input must survive stream-driven rerenders.
    await page.getByLabel(`Quantity for ${pooledA}`).fill('1');
    const created = await otherPlayer.request.post('/api/reservations', { data: {
      items: [{ stockId: pooledA, selection: { mode: 'pooled', quantity: 2 } }],
    } });
    expect(created.status()).toBe(201);
    const { expiresAt }: { expiresAt: string } = await created.json();
    for (const actor of [page, otherPlayer]) {
      await expect(available(actor, pooledA)).toHaveText('48');
      await expect.poll(() => events(actor, 'stock.updated')).toContainEqual({
        type: 'stock.updated', data: { offerId: offerA, stockId: pooledA, available: 48 },
      });
    }
    await expect(page.getByLabel(`Quantity for ${pooledA}`)).toHaveValue('1');
    await expect(available(otherOffer, pooledB)).toHaveText('50');
    expect(await events(otherOffer, 'stock.updated')).toEqual([]);

    const reads: string[] = [];
    for (const actor of [page, otherPlayer, otherOffer]) {
      actor.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'GET' && (/\/stocks(?:\/|$)/.test(path) || path.startsWith('/api/reservations'))) reads.push(path);
      });
    }
    serverClock.set(new Date(expiresAt));
    for (const actor of [page, otherPlayer]) {
      await expect(available(actor, pooledA)).toHaveText('50', { timeout: 15_000 });
      await expect.poll(() => events(actor, 'stock.updated')).toContainEqual({
        type: 'stock.updated', data: { offerId: offerA, stockId: pooledA, available: 50 },
      });
    }
    expect(reads).toEqual([]);
    await expect(available(otherOffer, pooledB)).toHaveText('50');
    expect(await events(otherOffer, 'stock.updated')).toEqual([]);

    // Return to the same offer: the old source is closed and the new snapshot is current.
    await page.getByRole('link', { name: 'Back to catalog' }).click();
    await expect.poll(async () => (await streams(page))[0]?.closed).toBe(true);
    await page.goBack();
    await expect(available(page, pooledA)).toHaveText('50');
    await expect.poll(async () => (await streams(page)).filter(stream => !stream.closed).length).toBe(1);
    await expect.poll(async () => (await streams(page)).at(-1)?.events).toEqual([{
      type: 'stock.snapshot', data: { offerId: offerA, stocks: [
        { stockId: numberedA, available: 10 }, { stockId: pooledA, available: 50 },
      ] },
    }]);
    const currentStocks = await page.request.get(`/api/offers/${offerA}/stocks`);
    expect((await currentStocks.json()).stocks.find((stock: { id: string }) => stock.id === pooledA).available).toBe(50);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect.poll(async () => (await streams(page)).every(stream => stream.closed)).toBe(true);
  } finally {
    await Promise.all([second.close(), third.close()]);
  }
});

test('INV-08 keeps newer live counts when a serial Refresh response arrives late', async ({ browser, baseURL, page }) => {
  const other = await browser.newContext({ baseURL });
  try {
    const buyer = await other.newPage();
    await observeStreams(page);
    await signIn(page, 'player1@dropvault.test');
    await signIn(buyer, 'player2@dropvault.test');
    await page.goto(`/offers/${offerA}`);
    await expect.poll(() => events(page, 'stock.snapshot')).toHaveLength(1);
    await card(page, numberedA).getByRole('button', { name: 'Choose serials' }).click();
    const grid = page.getByRole('grid', { name: 'Serial numbers' });
    await expect(grid).toBeVisible();
    await grid.getByRole('button', { name: '2 Free', exact: true }).click();
    await expect(grid.getByRole('button', { name: '2 Free', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const responseReady = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route(url => url.pathname === `/api/stocks/${numberedA}/serials`, async route => {
      const response = await route.fetch();
      const body: { serials: { state: string }[] } = await response.json();
      responseReady.resolve(body.serials.filter(serial => serial.state === 'free').length);
      await release.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    }, { times: 1 });
    try {
      await page.getByRole('button', { name: 'Refresh' }).click();
      expect(await responseReady.promise).toBe(10);
      const created = await buyer.request.post('/api/reservations', { data: {
        items: [{ stockId: numberedA, selection: { mode: 'serials', serials: [1] } }],
      } });
      expect(created.status()).toBe(201);
      await expect(available(page, numberedA)).toHaveText('9');
      await expect.poll(() => events(page, 'stock.updated')).toContainEqual({
        type: 'stock.updated', data: { offerId: offerA, stockId: numberedA, available: 9 },
      });
      await expect(grid.getByRole('button', { name: '1 Free', exact: true })).toBeVisible();
      await expect(grid.getByRole('button', { name: '2 Free', exact: true })).toHaveAttribute('aria-pressed', 'true');
    } finally { release.resolve(); }
    await delivered.promise;
    await expect(page.getByRole('status').filter({ hasText: 'Refreshing serial numbers' })).toHaveCount(0);
    await expect(available(page, numberedA)).toHaveText('9');
    await expect(available(page, pooledA)).toHaveText('50');
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(grid.getByRole('button', { name: '1 Reserved by another player', exact: true })).toBeVisible();
    await expect(grid.getByRole('button', { name: '2 Free', exact: true })).toHaveAttribute('aria-pressed', 'true');
  } finally { await other.close(); }
});

test('INV-08 keeps newer live counts when a conflict stock refresh arrives late', async ({ browser, baseURL, page }) => {
  const other = await browser.newContext({ baseURL });
  try {
    const buyer = await other.newPage();
    await observeStreams(page);
    await signIn(page, 'player1@dropvault.test');
    await signIn(buyer, 'player2@dropvault.test');
    await page.goto(`/offers/${offerA}`);
    await expect.poll(() => events(page, 'stock.snapshot')).toHaveLength(1);
    const responseReady = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route(url => url.pathname === `/api/offers/${offerA}/stocks`, async route => {
      const response = await route.fetch();
      const body: { stocks: { id: string; available: number }[] } = await response.json();
      responseReady.resolve(body.stocks.find(stock => stock.id === pooledA)!.available);
      await release.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    }, { times: 1 });
    try {
      await page.getByLabel(`Quantity for ${pooledA}`).fill('51');
      await page.getByRole('button', { name: 'Reserve' }).click();
      expect(await responseReady.promise).toBe(50);
      const created = await buyer.request.post('/api/reservations', { data: {
        items: [{ stockId: pooledA, selection: { mode: 'pooled', quantity: 2 } }],
      } });
      expect(created.status()).toBe(201);
      await expect(available(page, pooledA)).toHaveText('48');
      await expect.poll(() => events(page, 'stock.updated')).toContainEqual({
        type: 'stock.updated', data: { offerId: offerA, stockId: pooledA, available: 48 },
      });
    } finally { release.resolve(); }
    await delivered.promise;
    await expect(page.getByRole('alert')).toHaveText('Some selected stock is no longer available. Review the updated availability.');
    await expect(available(page, pooledA)).toHaveText('48');
    await expect(available(page, numberedA)).toHaveText('10');
    await expect(page.getByLabel(`Quantity for ${pooledA}`)).toHaveValue('51');
  } finally { await other.close(); }
});

test('INV-08 subscribes even when the offer has no cards', async ({ database, page }) => {
  await database.query('DELETE FROM stock_serials WHERE stock_id = $1', [`${offerB}-numbered`]);
  await database.query('DELETE FROM stocks WHERE offer_id = $1', [offerB]);
  await observeStreams(page);
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerB}`);
  await expect(page.getByText('No stock cards yet.')).toBeVisible();
  await expect.poll(() => events(page, 'stock.snapshot')).toEqual([{
    type: 'stock.snapshot', data: { offerId: offerB, stocks: [] },
  }]);
});

test('INV-08 reconnects to a fresh snapshot and rechecks an expired session', async ({ browser, baseURL, serverClock }) => {
  const proxy = await createDisconnectingProxy(baseURL!);
  const watcher = await browser.newContext({ baseURL: proxy.origin });
  const other = await browser.newContext({ baseURL });
  try {
    const page = await watcher.newPage();
    const buyer = await other.newPage();
    await observeStreams(page);
    await signIn(page, 'player1@dropvault.test');
    await signIn(buyer, 'player2@dropvault.test');
    await page.goto(`/offers/${offerA}`);
    await expect.poll(() => events(page, 'stock.snapshot')).toHaveLength(1);
    await page.getByLabel(`Quantity for ${pooledA}`).fill('1');
    const resume = proxy.disconnect();
    await expect.poll(async () => (await streams(page))[0]?.errors).toBeGreaterThan(0);
    const created = await buyer.request.post('/api/reservations', { data: {
      items: [{ stockId: pooledA, selection: { mode: 'pooled', quantity: 2 } }],
    } });
    expect(created.status()).toBe(201);
    resume();
    await expect.poll(() => events(page, 'stock.snapshot'), { timeout: 15_000 }).toHaveLength(2);
    expect((await events(page, 'stock.snapshot'))[1].data).toEqual({ offerId: offerA, stocks: [
      { stockId: numberedA, available: 10 }, { stockId: pooledA, available: 48 },
    ] });
    await expect(available(page, pooledA)).toHaveText('48');
    await expect(page.getByLabel(`Quantity for ${pooledA}`)).toHaveValue('1');

    const previousErrors = (await streams(page))[0].errors;
    const resumeAfterExpiry = proxy.disconnect();
    await expect.poll(async () => (await streams(page))[0]?.errors).toBeGreaterThan(previousErrors);
    serverClock.set(new Date(serverClock.now().getTime() + 24 * 60 * 60_000));
    resumeAfterExpiry();
    await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
    await expect.poll(async () => (await streams(page))[0]?.closed).toBe(true);
  } finally {
    await Promise.all([watcher.close(), other.close()]);
    await proxy.close();
  }
});

test('INV-09 ignores foreign and late events from a closed offer source', async ({ page }) => {
  await observeStreams(page);
  await signIn(page, 'player1@dropvault.test');
  await page.goto(`/offers/${offerA}`);
  await expect.poll(() => events(page, 'stock.snapshot')).toHaveLength(1);
  await page.getByRole('link', { name: 'Back to catalog' }).click();
  await expect.poll(async () => (await streams(page))[0]?.closed).toBe(true);
  await page.getByRole('link', { name: 'Ember Keep Scout Skin' }).click();
  await expect(page).toHaveURL(new RegExp(`/offers/${offerB}$`));
  await expect(available(page, pooledB)).toHaveText('50');
  await expect.poll(async () => (await streams(page)).at(-1)?.events).toEqual([{
    type: 'stock.snapshot', data: { offerId: offerB, stocks: [
      { stockId: `${offerB}-numbered`, available: 10 }, { stockId: pooledB, available: 50 },
    ] },
  }]);
  // Synthetic events are confined to this isolation test; the real-stream cases above do not inject any events.
  await page.evaluate(({ offerA, offerB, pooledA, pooledB }) => {
    const surface = globalThis as unknown as { injectStockEvent: (index: number, data: unknown) => void };
    surface.injectStockEvent(0, { offerId: offerB, stockId: pooledB, available: 0 });
    surface.injectStockEvent(1, { offerId: offerA, stockId: pooledB, available: 0 });
    surface.injectStockEvent(1, { offerId: offerB, stockId: pooledA, available: 0 });
    surface.injectStockEvent(1, { offerId: offerB, stockId: pooledB, available: 51 });
    surface.injectStockEvent(1, { offerId: offerB, stockId: `${offerB}-numbered`, available: 9 });
  }, { offerA, offerB, pooledA, pooledB });
  await expect(available(page, `${offerB}-numbered`)).toHaveText('9');
  await expect(available(page, pooledB)).toHaveText('50');
});

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}

function card(page: Page, id: string): Locator {
  return page.getByRole('list', { name: 'Stock cards' }).getByRole('listitem').filter({ hasText: id });
}

function available(page: Page, id: string): Locator {
  return card(page, id).getByText('Available', { exact: true }).locator('..').locator('dd');
}

async function observeStreams(page: Page) {
  await page.addInitScript(() => {
    const surface = globalThis as unknown as {
      EventSource: new (url: string | URL, init?: { withCredentials?: boolean }) => {
        addEventListener(type: string, handler: (event: { data: string }) => void): void;
        dispatchEvent(event: unknown): boolean;
        close(): void;
      };
      MessageEvent: new (type: string, options: { data: string }) => unknown;
      stockStreamTrace: ObservedStream[];
      injectStockEvent: (index: number, data: unknown) => void;
    };
    const NativeEventSource = surface.EventSource;
    const trace: ObservedStream[] = [];
    const sources: ObservedEventSource[] = [];
    surface.stockStreamTrace = trace;
    surface.injectStockEvent = (index, data) => {
      sources[index].dispatchEvent(new surface.MessageEvent('stock.updated', { data: JSON.stringify(data) }));
    };
    class ObservedEventSource extends NativeEventSource {
      private observed: ObservedStream;
      constructor(url: string | URL, init?: { withCredentials?: boolean }) {
        super(url, init);
        this.observed = { url: String(url), closed: false, errors: 0, events: [] };
        trace.push(this.observed);
        sources.push(this);
        this.addEventListener('error', () => { this.observed.errors += 1; });
        for (const type of ['stock.snapshot', 'stock.updated']) {
          this.addEventListener(type, event => {
            this.observed.events.push({ type, data: JSON.parse(event.data) as ObservedEvent['data'] });
          });
        }
      }
      override close() {
        this.observed.closed = true;
        super.close();
      }
    }
    surface.EventSource = ObservedEventSource;
  });
}

async function streams(page: Page): Promise<ObservedStream[]> {
  return page.evaluate(() => (globalThis as unknown as { stockStreamTrace: ObservedStream[] }).stockStreamTrace ?? []);
}

async function events(page: Page, type: string): Promise<ObservedEvent[]> {
  return (await streams(page)).flatMap(stream => stream.events.filter(event => event.type === type));
}

async function createDisconnectingProxy(baseURL: string) {
  const target = new URL(baseURL);
  const active = new Set<ServerResponse>();
  let gate = Promise.resolve();
  const server = createServer((incoming, outgoing) => {
    const isStream = incoming.url?.includes('/stock-events') ?? false;
    if (isStream) {
      active.add(outgoing);
      outgoing.once('close', () => active.delete(outgoing));
    }
    void (async () => {
      if (isStream) await gate;
      if (outgoing.destroyed) return;
      const upstream = request({
        hostname: target.hostname, port: target.port, path: incoming.url, method: incoming.method,
        headers: { ...incoming.headers, host: target.host },
      }, response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      outgoing.once('close', () => upstream.destroy());
      upstream.once('error', () => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      incoming.pipe(upstream);
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    disconnect() {
      const next = Promise.withResolvers<void>();
      gate = next.promise;
      for (const response of active) response.destroy();
      return () => next.resolve();
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
