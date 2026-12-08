import { expect, test } from '../fixtures.ts';
import { test as browserTest } from '../../web/tests/live/fixtures.ts';

test('DropVault API connects to a fresh, migrated test database', async ({ request, database }) => {
  const response = await request.get('/api/health');

  await expect(response).toBeOK();
  expect(await response.json()).toEqual({ data: { status: 'ok' } });
  const { rows } = await database.query('SELECT count(*)::int AS count FROM users');
  expect(rows).toEqual([{ count: 0 }]);
});

test('the mock payment provider answers HTTP on its own origin', async ({ playwright, providerURL }) => {
  const providerRequest = await playwright.request.newContext({ baseURL: providerURL });
  try {
    const response = await providerRequest.get('/health');

    await expect(response).toBeOK();
    expect(await response.json()).toEqual({ status: 'ok', service: 'mock-payment' });
  } finally {
    await providerRequest.dispose();
  }
});

browserTest('Chromium loads the React app and reaches its same-origin API', async ({ page }) => {
  const response = await page.goto('/');

  expect(response?.status()).toBe(200);
  await expect(page.locator('#root')).not.toBeEmpty();
  const health = await page.evaluate(async () => {
    const response = await fetch('/api/health');
    return { status: response.status, body: await response.json() };
  });
  expect(health).toEqual({ status: 200, body: { data: { status: 'ok' } } });
});

test('the test clock can reach an exact deadline', async ({ serverClock }) => {
  const deadline = new Date(serverClock.now().getTime() + 7 * 60_000);

  serverClock.set(deadline);

  expect(serverClock.now()).toEqual(deadline);
});
