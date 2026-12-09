import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { confirmReservationPayment } from '../../../tests/fixtures.ts';
import { expect, test } from './payment-fixtures.ts';

const offerId = 'users-ui-offer';
const pooledId = 'users-ui-pool';
const numberedId = 'users-ui-serials';

// Failure traces can retain private claim links and sign-in form values.
test.use({ trace: 'off' });

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
  await database.query(`
    INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
    VALUES ('users-ui-offer', 'demo-arena', 'Users UI offer', 'skin', 1250, 20,
      '2026-12-08T09:00:00Z', '2026-12-10T12:00:00Z');
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('users-ui-pool', 'users-ui-offer', 'pooled', 20), ('users-ui-serials', 'users-ui-offer', 'numbered', 6);
    INSERT INTO stock_serials (stock_id, serial_number) SELECT 'users-ui-serials', generate_series(1, 6)
  `);
});

test('PLY-01 PLY-02 PLY-03 PLY-04 @payments shows owned purchases and decodes two actual receipt QRs', async ({ page, browser, baseURL, providerURL }) => {
  const second = await browser.newContext({ baseURL });
  try {
    const other = await second.newPage();
    await signIn(page, 'player1@dropvault.test');
    await signIn(other, 'player2@dropvault.test');
    const pooled = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 2 } });
    const numbered = await buy(page, providerURL, { stockId: numberedId, selection: { mode: 'serials', serials: [1, 3] } });
    const otherOrder = await buy(other, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } });
    const gift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const own = (await (await page.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    const theirs = (await (await other.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    expect(own.map(purchase => purchase.orderId).sort()).toEqual([pooled, numbered].sort());
    expect(theirs.map(purchase => purchase.orderId).sort()).toEqual([otherOrder, gift].sort());
    expect(new Set(own.map(purchase => purchase.receiptId)).size).toBe(2);
    await page.getByRole('link', { name: 'My purchases' }).click();
    const first = page.getByRole('article', { name: `Purchase ${pooled}` });
    const secondPurchase = page.getByRole('article', { name: `Purchase ${numbered}` });
    await expect(first.getByText('Users UI offer')).toBeVisible();
    await expect(first.getByText('Quantity: 2')).toBeVisible();
    await expect(first.getByText('Total (minor units): 2500')).toBeVisible();
    await expect(secondPurchase.getByText('Serials: 1, 3')).toBeVisible();
    await page.addScriptTag({ path: fileURLToPath(new URL('./vendor/jsqr/jsQR.js', import.meta.url)) });
    for (const purchase of own) {
      const card = page.getByRole('article', { name: `Purchase ${purchase.orderId}` });
      await expect(card.getByText('Status: confirmed', { exact: true })).toBeVisible();
      await expect(card.locator('time')).toHaveText(purchase.purchasedAt);
      await expect(card.getByText(`Total (minor units): ${purchase.totalMinor}`)).toBeVisible();
      const qr = page.getByRole('img', { name: `Receipt QR for ${purchase.orderId}` });
      expect(await decodeQr(page, qr)).toBe(purchase.receiptId);
    }
    await page.reload();
    await expect(page.getByRole('heading', { name: 'My purchases' })).toBeVisible();
    expect(await (await page.request.get('/api/session')).json()).toMatchObject({ userId: 'demo-player-1', role: 'player' });
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await page.request.get('/api/session')).status()).toBe(401);
    expect((await page.request.get('/api/purchases')).status()).toBe(401);
    await page.goto('/purchases');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await signInForm(page, 'player1@dropvault.test');
    await expect(page).toHaveURL(/\/purchases$/);
    await expect(page.getByRole('article', { name: `Purchase ${pooled}` })).toBeVisible();
    await other.goto('/purchases');
    await expect(other.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    await expect(other.getByRole('article', { name: `Purchase ${pooled}` })).toHaveCount(0);
    expect((await page.request.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    await focusPage(page);
    await expect(page.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    await expect(page.getByRole('article', { name: `Purchase ${pooled}` })).toHaveCount(0);
  } finally { await second.close(); }
});

test('GFT-01 GFT-06 @payments preserves a guest link through the wrong account until its recipient claims', async ({ page, browser, baseURL, providerURL }) => {
  const recipientContext = await browser.newContext({ baseURL });
  const guestContext = await browser.newContext({ baseURL });
  try {
    const recipient = await recipientContext.newPage();
    const guest = await guestContext.newPage();
    await signIn(page, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const before = (await (await recipient.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    const expected = before.find(purchase => purchase.orderId === gift)!;
    expect(expected).toBeTruthy();
    const buyerInbox = await (await page.request.get('/api/gifts/inbox')).json() as { gifts: unknown[] };
    expect(buyerInbox.gifts).toHaveLength(0);
    const { claimPath } = await giftLink(recipient, gift);
    await page.goto('/purchases');
    await expect(page.getByRole('link', { name: `Claim gift for order ${gift}` })).toHaveCount(0);
    await recipient.goto('/purchases');
    await expect(recipient.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    await expect(recipient.getByRole('link', { name: `Claim gift for order ${gift}` })).toHaveAttribute('href', claimPath);
    const token = new URL(claimPath, baseURL).hash.slice('#token='.length);
    const gets: string[] = [];
    const messages: string[] = [];
    let claims = 0;
    guest.on('request', request => {
      if (request.method() === 'GET') gets.push(request.url());
      if (new URL(request.url()).pathname === '/api/gifts/claim' && request.method() === 'POST') claims += 1;
    });
    guest.on('console', message => messages.push(message.text()));
    await guest.goto(claimPath);
    await expect(guest.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await guest.reload();
    await signInForm(guest, 'player1@dropvault.test');
    await expect(guest).toHaveURL(new RegExp(`/gifts/claim#token=${token}$`));
    expect(claims).toBe(0);
    const [wrong] = await Promise.all([
      guest.waitForResponse(response => new URL(response.url()).pathname === '/api/gifts/claim', { timeout: 5_000 }),
      guest.getByRole('button', { name: 'Claim gift' }).click(),
    ]);
    expect(wrong.status()).toBe(404);
    const unavailable = await wrong.json();
    expect(unavailable).toEqual({ error: { code: 'GIFT_CLAIM_UNAVAILABLE', message: 'Gift claim is unavailable.' } });
    await expect(guest.getByRole('alert')).toHaveText('This gift link is unavailable.');
    expect((await (await recipient.request.get('/api/gifts/inbox')).json()).gifts).toHaveLength(1);
    await guest.getByRole('button', { name: 'Sign out' }).click();
    await signInForm(guest, 'player2@dropvault.test');
    await expect(guest).toHaveURL(new RegExp(`/gifts/claim#token=${token}$`));
    await guest.reload();
    expect(claims).toBe(1);
    await guest.getByRole('button', { name: 'Claim gift' }).click();
    await expect(guest.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    await guest.addScriptTag({ path: fileURLToPath(new URL('./vendor/jsqr/jsQR.js', import.meta.url)) });
    expect(await decodeQr(guest, guest.getByRole('img', { name: `Receipt QR for ${gift}` }))).toBe(expected.receiptId);
    expect(claims).toBe(2);
    await guest.reload();
    const [repeated] = await Promise.all([
      guest.waitForResponse(response => new URL(response.url()).pathname === '/api/gifts/claim'),
      guest.getByRole('button', { name: 'Claim gift' }).click(),
    ]);
    expect(repeated.status()).toBe(404);
    expect(await repeated.json()).toEqual(unavailable);
    await expect(guest.getByRole('alert')).toHaveText('This gift link is unavailable.');
    expect((await (await recipient.request.get('/api/purchases')).json()).purchases).toContainEqual(expected);
    expect(gets.some(url => url.includes(token))).toBe(false);
    expect(messages.some(message => message.includes(token))).toBe(false);
  } finally { await Promise.all([recipientContext.close(), guestContext.close()]); }
});

test('GFT-06 @payments requires a fresh click after another tab changes the player session', async ({ page, browser, baseURL, providerURL }) => {
  const recipientContext = await browser.newContext({ baseURL });
  const switchContext = await browser.newContext({ baseURL });
  try {
    const recipient = await recipientContext.newPage();
    const switching = await switchContext.newPage();
    await signIn(page, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    await signIn(switching, 'player1@dropvault.test');
    const gift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const { claimPath } = await giftLink(recipient, gift);
    await switching.goto(claimPath);
    await expect(switching.getByRole('button', { name: 'Claim gift' })).toBeVisible();
    expect((await switching.request.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    let claims = 0;
    switching.on('request', request => {
      if (new URL(request.url()).pathname === '/api/gifts/claim' && request.method() === 'POST') claims += 1;
    });
    const [checked] = await Promise.all([
      switching.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.request().method() === 'GET'),
      switching.getByRole('button', { name: 'Claim gift' }).click(),
    ]);
    expect((await checked.json()).userId).toBe('demo-player-2');
    expect(claims).toBe(0);
    await expect(switching.getByRole('button', { name: 'Claim gift' })).toBeVisible();
    await switching.getByRole('button', { name: 'Claim gift' }).click();
    await expect(switching.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    expect(claims).toBe(1);
  } finally { await Promise.all([recipientContext.close(), switchContext.close()]); }
});

test('GFT-02 @payments prevents duplicate UI clicks and races independent recipient sessions', async ({ page, browser, baseURL, providerURL }) => {
  const firstContext = await browser.newContext({ baseURL });
  const secondContext = await browser.newContext({ baseURL });
  try {
    const first = await firstContext.newPage();
    const second = await secondContext.newPage();
    await signIn(page, 'player1@dropvault.test');
    await signIn(first, 'player2@dropvault.test');
    await signIn(second, 'player2@dropvault.test');
    const gift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const { claimPath } = await giftLink(first, gift);
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    await first.route(url => url.pathname === '/api/gifts/claim', async route => {
      requests += 1;
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    try {
      await first.goto(claimPath);
      await first.getByRole('button', { name: 'Claim gift' }).click();
      await held.promise;
      await expect(first.getByRole('button', { name: 'Claiming…' })).toBeDisabled();
      await first.getByRole('button', { name: 'Claiming…' }).evaluate(node => (node as unknown as { click: () => void }).click());
      expect(requests).toBe(1);
    } finally { release.resolve(); }
    await expect(first.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    expect(requests).toBe(1);

    const nextGift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const next = await giftLink(first, nextGift);
    const before = (await (await first.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    await Promise.all([first.goto(next.claimPath), second.goto(next.claimPath)]);
    const results = await Promise.all([first, second].map(async actor => {
      const [response] = await Promise.all([
        actor.waitForResponse(result => new URL(result.url()).pathname === '/api/gifts/claim', { timeout: 5_000 }),
        actor.getByRole('button', { name: 'Claim gift' }).click(),
      ]);
      return response.status();
    }));
    expect(results.sort()).toEqual([200, 404]);
    await expect.poll(async () => (
      await Promise.all([first, second].map(actor => actor.getByRole('article', { name: `Purchase ${nextGift}` }).count()))
    ).sort()).toEqual([0, 1]);
    await expect.poll(async () => (
      await Promise.all([first, second].map(actor => actor.getByRole('alert').count()))
    ).sort()).toEqual([0, 1]);
    const purchases = (await (await first.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    expect(purchases).toEqual(before);
    expect(purchases.some(purchase => purchase.orderId === gift)).toBe(true);
    expect(purchases.some(purchase => purchase.orderId === nextGift)).toBe(true);
  } finally { await Promise.all([firstContext.close(), secondContext.close()]); }
});

test('GFT-03 @payments uses the same unavailable message for expired and unknown links while retaining the purchase', async ({ page, browser, baseURL, providerURL, serverClock }) => {
  const context = await browser.newContext({ baseURL });
  try {
    const recipient = await context.newPage();
    await signIn(page, 'player1@dropvault.test');
    await signIn(recipient, 'player2@dropvault.test');
    const gift = await buy(page, providerURL, { stockId: pooledId, selection: { mode: 'pooled', quantity: 1 } }, 'demo-player-2');
    const { claimPath, expiresAt } = await giftLink(recipient, gift);
    const before = (await (await recipient.request.get('/api/purchases')).json()).purchases as PurchaseResponse[];
    serverClock.set(new Date(expiresAt));
    await recipient.goto('/login');
    await expect(recipient.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await signInForm(recipient, 'player2@dropvault.test');
    await expect(recipient.getByRole('heading', { name: 'Storefront' })).toBeVisible();
    await recipient.goto(claimPath);
    await expect(recipient.getByRole('button', { name: 'Claim gift' })).toBeVisible({ timeout: 3_000 });
    const [expired] = await Promise.all([
      recipient.waitForResponse(response => new URL(response.url()).pathname === '/api/gifts/claim', { timeout: 5_000 }),
      recipient.getByRole('button', { name: 'Claim gift' }).click(),
    ]);
    expect(expired.status()).toBe(404);
    const error = await expired.json();
    expect(error).toEqual({ error: { code: 'GIFT_CLAIM_UNAVAILABLE', message: 'Gift claim is unavailable.' } });
    await expect(recipient.getByRole('alert')).toHaveText('This gift link is unavailable.');
    await recipient.goto('/gifts/claim#token=unknown-token');
    const [unknown] = await Promise.all([
      recipient.waitForResponse(response => new URL(response.url()).pathname === '/api/gifts/claim', { timeout: 5_000 }),
      recipient.getByRole('button', { name: 'Claim gift' }).click(),
    ]);
    expect(unknown.status()).toBe(404);
    expect(await unknown.json()).toEqual(error);
    await expect(recipient.getByRole('alert')).toHaveText('This gift link is unavailable.');
    expect((await (await recipient.request.get('/api/purchases')).json()).purchases).toEqual(before);
    await recipient.goto('/purchases');
    await expect(recipient.getByRole('article', { name: `Purchase ${gift}` })).toBeVisible();
    await expect(recipient.getByText('No gift links yet.')).toBeVisible();
  } finally { await context.close(); }
});

interface PurchaseResponse { orderId: string; receiptId: string; purchasedAt: string; totalMinor: number }
type Item = { stockId: string; selection: { mode: 'pooled'; quantity: number } | { mode: 'serials'; serials: number[] } };

async function signInForm(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await signInForm(page, email);
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
}

async function buy(page: Page, providerURL: string, item: Item, recipientId?: string): Promise<string> {
  const reservation = await page.request.post('/api/reservations', { data: { items: [item], ...(recipientId ? { recipientId } : {}) } });
  expect(reservation.status()).toBe(201);
  const { reservationId } = await reservation.json() as { reservationId: string };
  return (await confirmReservationPayment(page.request, providerURL, reservationId)).orderId;
}

async function giftLink(page: Page, orderId: string): Promise<{ claimPath: string; expiresAt: string }> {
  const response = await page.request.get('/api/gifts/inbox');
  expect(response.status()).toBe(200);
  const { gifts } = await response.json() as { gifts: { orderId: string; claimPath: string; expiresAt: string }[] };
  return gifts.find(gift => gift.orderId === orderId)!;
}

async function focusPage(page: Page) {
  // Headless Chromium keeps tabs focused, so dispatch the browser's focus event after changing the cookie.
  await page.evaluate(() => {
    const surface = globalThis as unknown as { Event: new (type: string) => unknown; dispatchEvent: (event: unknown) => boolean };
    surface.dispatchEvent(new surface.Event('focus'));
  });
}

async function decodeQr(page: Page, locator: Locator): Promise<string | undefined> {
  const image = await locator.screenshot();
  return page.evaluate(async encoded => {
    const surface = globalThis as unknown as {
      Image: new () => { src: string; decode: () => Promise<void>; naturalWidth: number; naturalHeight: number };
      document: { createElement: (tag: 'canvas') => {
        width: number; height: number;
        getContext: (type: '2d') => { drawImage: (image: unknown, x: number, y: number) => void;
          getImageData: (x: number, y: number, width: number, height: number) => { data: Uint8ClampedArray } } | null;
      } };
      jsQR: (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
    };
    const image = new surface.Image();
    image.src = `data:image/png;base64,${encoded}`;
    await image.decode();
    const canvas = surface.document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    return surface.jsQR(pixels.data, canvas.width, canvas.height)?.data;
  }, image.toString('base64'));
}
