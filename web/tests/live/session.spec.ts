import type { Page } from '@playwright/test';
import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const demoPassword = 'DropVault-Demo!';
const player = {
  role: 'player',
  email: 'player1@dropvault.test',
  userId: 'demo-player-1',
  title: 'Storefront',
  home: '/',
  otherArea: '/admin',
};
const admin = {
  role: 'admin',
  email: 'admin@dropvault.test',
  userId: 'demo-admin',
  title: 'Back office',
  home: '/admin',
  otherArea: '/',
};

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('PLY-01 signs in a seeded player after rejecting invalid credentials', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  await fillCredentials(page, player.email, 'incorrect-password');
  const [rejected] = await Promise.all([
    waitForSessionResponse(page, 'POST'),
    page.getByLabel('Password').press('Enter'),
  ]);
  expect(rejected.status()).toBe(401);
  expect(await rejected.json()).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });
  await expect(page.getByRole('alert')).toHaveText('Email or password is incorrect.');
  await expect(page.getByLabel('Password')).toBeFocused();
  await expect(page).toHaveURL(/\/login$/);

  await fillCredentials(page, player.email, demoPassword);
  const [signedIn] = await Promise.all([
    waitForSessionResponse(page, 'POST'),
    page.getByLabel('Password').press('Enter'),
  ]);
  expect(signedIn.status()).toBe(200);
  expect(await signedIn.json()).toEqual({ userId: player.userId, role: player.role });
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();
});

for (const account of [player, admin]) {
  test(`PLY-04 restores the ${account.role} session, keeps its role routes and signs out`, async ({ page, context }) => {
    await page.goto(account.home);
    await expect(page).toHaveURL(/\/login$/);
    await fillCredentials(page, account.email, demoPassword);

    const [signedIn] = await Promise.all([
      waitForSessionResponse(page, 'POST'),
      page.getByRole('button', { name: 'Sign in' }).click(),
    ]);
    expect(signedIn.status()).toBe(200);
    const session = { userId: account.userId, role: account.role };
    expect(await signedIn.json()).toEqual(session);
    await expect(page).toHaveURL(url => url.pathname === account.home);
    await expect(page.getByRole('heading', { name: account.title })).toBeVisible();
    expect(await context.cookies()).toEqual([expect.objectContaining({ httpOnly: true })]);

    const [restored] = await Promise.all([waitForSessionResponse(page, 'GET'), page.reload()]);
    expect(restored.status()).toBe(200);
    expect(await restored.json()).toEqual(session);
    await expect(page.getByRole('heading', { name: account.title })).toBeVisible();

    await page.goto(account.otherArea);
    await expect(page).toHaveURL(url => url.pathname === account.home);
    await expect(page.getByRole('heading', { name: account.title })).toBeVisible();

    const [signedOut] = await Promise.all([
      waitForSessionResponse(page, 'DELETE'),
      page.getByRole('button', { name: 'Sign out' }).click(),
    ]);
    expect(signedOut.status()).toBe(204);
    expect(await context.cookies()).toEqual([]);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    const currentSession = await page.request.get('/api/session');
    expect(currentSession.status()).toBe(401);
    expect(await currentSession.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });

    await page.goto(account.home);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });
}

async function fillCredentials(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
}

function waitForSessionResponse(page: Page, method: 'POST' | 'GET' | 'DELETE') {
  return page.waitForResponse(response => (
    new URL(response.url()).pathname === '/api/session' && response.request().method() === method
  ));
}
