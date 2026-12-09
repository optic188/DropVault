import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

test.use({ trace: 'off' });

test('PLY-01 shows the player purchase history and both card types', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  await page.route(url => url.pathname === '/api/purchases', async route => {
    await route.fulfill({ json: { purchases: [
      { orderId: 'order-pool', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
        receiptId: 'receipt-pool', items: [{ offerId: 'offer-pool', offerName: 'Pool offer', stockId: 'pool-card', stockType: 'pooled', quantity: 2 }] },
      { orderId: 'order-number', purchasedAt: '2026-12-08T11:00:00Z', status: 'confirmed', totalMinor: 2000,
        receiptId: 'receipt-number', items: [{ offerId: 'offer-number', offerName: 'Numbered offer', stockId: 'numbered-card', stockType: 'numbered', serials: [3, 5] }] },
    ] } });
  });
  await page.route(url => url.pathname === '/api/gifts/inbox', async route => route.fulfill({ json: { gifts: [] } }));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: 'My purchases' }).click({ timeout: 3_000 });
  await expect(page.getByRole('heading', { name: 'My purchases' })).toBeVisible();
  await expect(page.getByText('Pool offer')).toBeVisible();
  await expect(page.getByText('Quantity: 2')).toBeVisible();
  await expect(page.getByText('Numbered offer')).toBeVisible();
  await expect(page.getByText('Serials: 3, 5')).toBeVisible();
});

test('GFT-01 shows an unclaimed gift in purchases and its inbox link', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const claimPath = '/gifts/claim#token=inbox-gift-token';
  await page.route(url => url.pathname === '/api/purchases', async route => route.fulfill({ json: { purchases: [
    { orderId: 'inbox-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
      receiptId: 'inbox-receipt', items: [{ offerId: 'offer', offerName: 'Inbox gift', stockId: 'card', stockType: 'pooled', quantity: 1 }] },
  ] } }));
  await page.route(url => url.pathname === '/api/gifts/inbox', async route => route.fulfill({ json: {
    gifts: [{ orderId: 'inbox-order', claimPath, expiresAt: '2026-12-09T10:00:00Z' }],
  } }));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player2@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: 'My purchases' }).click();
  await expect(page.getByText('Inbox gift')).toBeVisible();
  const claim = page.getByRole('link', { name: 'Claim gift for order inbox-order' });
  await expect(claim).toHaveAttribute('href', claimPath, { timeout: 3_000 });
  await claim.click();
  await expect(page).toHaveURL(new RegExp(`${claimPath}$`));
  await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
});

test('GFT-06 retains the fragment through guest sign-in and a wrong account until the recipient claims', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const token = 'contract-gift-token';
  const purchase = { orderId: 'gift-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
    receiptId: 'gift-receipt', items: [{ offerId: 'gift-offer', offerName: 'Gift offer', stockId: 'gift-card', stockType: 'pooled', quantity: 1 }] };
  const gets: string[] = [];
  const messages: string[] = [];
  let claims = 0;
  let recipient = false;
  page.on('request', request => { if (request.method() === 'GET') gets.push(request.url()); });
  page.on('console', message => messages.push(message.text()));
  await page.route(url => url.pathname === '/api/gifts/claim', async route => {
    claims += 1;
    expect(route.request().postDataJSON()).toEqual({ token });
    await route.fulfill(recipient
      ? { json: purchase }
      : { status: 404, json: { error: { code: 'GIFT_CLAIM_UNAVAILABLE', message: 'Gift unavailable.' } } });
  });
  await page.goto(`/gifts/claim#token=${token}`);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.reload();
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new RegExp(`/gifts/claim#token=${token}$`), { timeout: 3_000 });
  expect(claims).toBe(0);
  await page.getByRole('button', { name: 'Claim gift' }).click();
  await expect(page.getByRole('alert')).toHaveText('This gift link is unavailable.');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  recipient = true;
  await page.getByLabel('Email').fill('player2@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new RegExp(`/gifts/claim#token=${token}$`));
  await page.reload();
  expect(claims).toBe(1);
  await page.getByRole('button', { name: 'Claim gift' }).click();
  await expect(page.getByText('Gift offer')).toBeVisible();
  await expect(page.getByRole('img', { name: 'Receipt QR for gift-order' })).toBeVisible();
  expect(claims).toBe(2);
  expect(gets.some(url => url.includes(token))).toBe(false);
  expect(messages.some(message => message.includes(token))).toBe(false);
});

test('GFT-06 does not claim when another tab changed the player session', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const token = 'changed-session-token';
  const purchase = { orderId: 'changed-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
    receiptId: 'changed-receipt', items: [{ offerId: 'offer', offerName: 'Changed gift', stockId: 'card', stockType: 'pooled', quantity: 1 }] };
  let claims = 0;
  await page.route(url => url.pathname === '/api/gifts/claim', async route => {
    claims += 1;
    await route.fulfill({ json: purchase });
  });
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
  await page.goto(`/gifts/claim#token=${token}`);
  await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
  const changed = await page.request.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } });
  expect(changed.status()).toBe(200);
  const [checked] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.request().method() === 'GET'),
    page.getByRole('button', { name: 'Claim gift' }).click(),
  ]);
  expect((await checked.json()).userId).toBe('demo-player-2');
  expect(claims).toBe(0);
  await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
  await page.getByRole('button', { name: 'Claim gift' }).click();
  await expect(page.getByText('Changed gift')).toBeVisible();
  expect(claims).toBe(1);
});

test('PLY-01 shows loading, error and empty history states', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let retry = false;
  await page.route(url => url.pathname === '/api/purchases', async route => {
    if (!retry) {
      received.resolve();
      await release.promise;
      await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'Temporary failure.' } } }).catch(() => {});
    } else await route.fulfill({ json: { purchases: [] } });
  });
  await page.route(url => url.pathname === '/api/gifts/inbox', async route => route.fulfill({ json: { gifts: [] } }));
  try {
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'My purchases' }).click();
    await received.promise;
    await expect(page.getByText('Loading purchases…')).toBeVisible();
    release.resolve();
    await expect(page.getByText('Could not load purchases.')).toBeVisible();
    retry = true;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('No purchases yet.')).toBeVisible();
    await expect(page.getByText('No gift links yet.')).toBeVisible();
  } finally { release.resolve(); }
});

test('PLY-02 does not display a late purchase response from the previous player', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let switched = false;
  let pending = 0;
  await page.route(url => url.pathname === '/api/purchases', async route => {
    const old = !switched;
    if (old) { pending += 1; received.resolve(); await release.promise; }
    try { await route.fulfill({ json: { purchases: [{
      orderId: old ? 'old-order' : 'new-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
      receiptId: old ? 'old-receipt' : 'new-receipt', items: [{ offerId: 'offer', offerName: old ? 'Old purchase' : 'New purchase', stockId: 'card', stockType: 'pooled', quantity: 1 }],
    }] } }); } catch { /* The old request can be aborted when the session changes. */ }
    finally { if (old) pending -= 1; }
  });
  await page.route(url => url.pathname === '/api/gifts/inbox', async route => route.fulfill({ json: { gifts: [] } }));
  try {
    await page.goto('/login');
    await page.getByLabel('Email').fill('player1@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('link', { name: 'My purchases' }).click();
    await received.promise;
    switched = true;
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByLabel('Email').fill('player2@dropvault.test');
    await page.getByLabel('Password').fill('DropVault-Demo!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('New purchase')).toBeVisible();
    release.resolve();
    await expect.poll(() => pending).toBe(0);
    await expect(page.getByText('New purchase')).toBeVisible();
    await expect(page.getByText('Old purchase')).toHaveCount(0);
  } finally { release.resolve(); }
});

test('PLY-02 hides old purchases while rechecking a session on returning to the tab', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  let switched = false;
  await page.route(url => url.pathname === '/api/purchases', async route => route.fulfill({ json: { purchases: [{
    orderId: switched ? 'new-order' : 'old-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
    receiptId: switched ? 'new-receipt' : 'old-receipt', items: [{ offerId: 'offer', offerName: switched ? 'New purchase' : 'Old purchase', stockId: 'card', stockType: 'pooled', quantity: 1 }],
  }] } }));
  await page.route(url => url.pathname === '/api/gifts/inbox', async route => route.fulfill({ json: { gifts: [] } }));
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('link', { name: 'My purchases' }).click();
  await expect(page.getByText('Old purchase')).toBeVisible();
  const other = await page.context().newPage();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await other.goto('/');
    await other.bringToFront();
    expect((await other.request.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    switched = true;
    await page.route(url => url.pathname === '/api/session', async route => {
      checking.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await page.bringToFront();
    await focusPage(page);
    await Promise.race([checking.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('No session check on focus.')), 3_000))]);
    await expect(page.getByText('Old purchase')).toBeHidden();
    release.resolve();
    await expect(page.getByText('New purchase')).toBeVisible();
    await expect(page.getByText('Old purchase')).toHaveCount(0);
  } finally { release.resolve(); await other.close(); }
});

test('GFT-06 hides a claimed receipt while rechecking a changed session on returning to the tab', async ({ page, database }) => {
  await applyMigrations(database, { seedDemo: true });
  const purchase = { orderId: 'focus-order', purchasedAt: '2026-12-08T10:00:00Z', status: 'confirmed', totalMinor: 1250,
    receiptId: 'focus-receipt', items: [{ offerId: 'offer', offerName: 'Focus gift', stockId: 'card', stockType: 'pooled', quantity: 1 }] };
  let claims = 0;
  await page.route(url => url.pathname === '/api/gifts/claim', async route => { claims += 1; await route.fulfill({ json: purchase }); });
  await page.goto('/login');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
  await page.goto('/gifts/claim#token=focus-token');
  await page.getByRole('button', { name: 'Claim gift' }).click();
  await expect(page.getByText('Focus gift')).toBeVisible();
  const other = await page.context().newPage();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await other.goto('/');
    await other.bringToFront();
    expect((await other.request.post('/api/session', { data: { email: 'player2@dropvault.test', password: 'DropVault-Demo!' } })).status()).toBe(200);
    await page.route(url => url.pathname === '/api/session', async route => {
      checking.resolve();
      await release.promise;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await page.bringToFront();
    await focusPage(page);
    await Promise.race([checking.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('No session check on focus.')), 3_000))]);
    await expect(page.getByText('Focus gift')).toBeHidden();
    release.resolve();
    await expect(page.getByRole('button', { name: 'Claim gift' })).toBeVisible();
    await expect(page.getByText('Focus gift')).toHaveCount(0);
    expect(claims).toBe(1);
    await expect(page).toHaveURL(/\/gifts\/claim#token=focus-token$/);
  } finally { release.resolve(); await other.close(); }
});

async function focusPage(page: import('@playwright/test').Page) {
  // Headless Chromium keeps both tabs focused; dispatch the browser focus event after switching tabs.
  await page.evaluate(() => {
    const surface = globalThis as unknown as { Event: new (type: string) => unknown; dispatchEvent: (event: unknown) => boolean };
    surface.dispatchEvent(new surface.Event('focus'));
  });
}
