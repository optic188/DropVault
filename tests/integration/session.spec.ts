import { applyMigrations } from '../../api/src/db/migrate.ts';
import { expect, test } from '../fixtures.ts';

const demoPassword = 'DropVault-Demo!';
const playerEmail = 'player1@dropvault.test';
const adminEmail = 'admin@dropvault.test';
const player = { userId: 'demo-player-1', role: 'player' };
const admin = { userId: 'demo-admin', role: 'admin' };

test.beforeEach(async ({ database }) => {
  await applyMigrations(database, { seedDemo: true });
});

test('PLY-01 signs in seeded players and admins in separate sessions', async ({ request, playwright, apiURL }) => {
  const adminRequest = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const playerLogin = await request.post('/api/session', { data: { email: playerEmail, password: demoPassword } });
    expect(playerLogin.status()).toBe(200);
    expect(await playerLogin.json()).toEqual(player);
    expect(playerLogin.headers()['set-cookie']).toMatch(/;\s*HttpOnly\b/i);

    const adminLogin = await adminRequest.post('/api/session', { data: { email: adminEmail, password: demoPassword } });
    expect(adminLogin.status()).toBe(200);
    expect(await adminLogin.json()).toEqual(admin);
    expect(adminLogin.headers()['set-cookie']).toMatch(/;\s*HttpOnly\b/i);

    const adminSession = await adminRequest.get('/api/session');
    expect(adminSession.status()).toBe(200);
    expect(await adminSession.json()).toEqual(admin);
    expect(await (await request.get('/api/session')).json()).toEqual(player);
  } finally {
    await adminRequest.dispose();
  }
});

test('PLY-01 rejects wrong credentials with the same error for unknown accounts', async ({ request }) => {
  const wrongPassword = await request.post('/api/session', { data: { email: playerEmail, password: 'wrong-password' } });
  expect(wrongPassword.status()).toBe(401);
  const invalidCredentials = await wrongPassword.json();
  expect(invalidCredentials).toEqual({ error: { code: 'INVALID_CREDENTIALS', message: expect.any(String) } });
  expect(wrongPassword.headers()['set-cookie']).toBeUndefined();

  const unknownAccount = await request.post('/api/session', {
    data: { email: 'unknown@dropvault.test', password: demoPassword },
  });
  expect(unknownAccount.status()).toBe(401);
  expect(await unknownAccount.json()).toEqual(invalidCredentials);
  expect(unknownAccount.headers()['set-cookie']).toBeUndefined();
});

test('PLY-01 rejects malformed JSON and invalid credentials input', async ({ request }) => {
  const invalidBody = await request.post('/api/session', { data: { email: playerEmail } });
  const malformedJson = await request.post('/api/session', {
    headers: { 'content-type': 'application/json' },
    data: '{"email":',
  });

  for (const response of [invalidBody, malformedJson]) {
    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(response.headers()['set-cookie']).toBeUndefined();
  }
});

test('PLY-04 rejects guests, restores the player session and clears it on logout', async ({ request }) => {
  const guestSession = await request.get('/api/session');
  expect(guestSession.status()).toBe(401);
  const unauthenticated = await guestSession.json();
  expect(unauthenticated).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });

  const guestLogout = await request.delete('/api/session');
  expect(guestLogout.status()).toBe(401);
  expect(await guestLogout.json()).toEqual(unauthenticated);

  const login = await request.post('/api/session', { data: { email: playerEmail, password: demoPassword } });
  expect(login.status()).toBe(200);

  const session = await request.get('/api/session');
  expect(session.status()).toBe(200);
  expect(await session.json()).toEqual(player);

  const logout = await request.delete('/api/session');
  expect(logout.status()).toBe(204);
  expect(await logout.text()).toBe('');
  expect((await request.storageState()).cookies).toEqual([]);

  const signedOutSession = await request.get('/api/session');
  expect(signedOutSession.status()).toBe(401);
  expect(await signedOutSession.json()).toEqual(unauthenticated);
});

test('PLY-04 rejects a changed signature and expires the saved cookie at the server deadline', async ({
  request, playwright, apiURL, serverClock,
}) => {
  const login = await request.post('/api/session', { data: { email: playerEmail, password: demoPassword } });
  expect(login.status()).toBe(200);
  const [cookie] = (await request.storageState()).cookies;
  const maxAge = /;\s*Max-Age=(\d+)/i.exec(login.headers()['set-cookie'] ?? '')?.[1];
  expect(Number(maxAge)).toBeGreaterThan(0);

  const guest = await playwright.request.newContext({ baseURL: apiURL });
  try {
    const signatureStart = cookie.value.lastIndexOf('.') + 1;
    const replacement = cookie.value[signatureStart] === 'A' ? 'B' : 'A';
    const changed = cookie.value.slice(0, signatureStart) + replacement + cookie.value.slice(signatureStart + 1);
    const invalid = await guest.get('/api/session', { headers: { cookie: `${cookie.name}=${changed}` } });
    expect(invalid.status()).toBe(401);
    expect(await invalid.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });

    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const expiresAt = serverClock.now().getTime() + Number(maxAge) * 1_000;
    serverClock.set(new Date(expiresAt - 1));
    expect((await guest.get('/api/session', { headers })).status()).toBe(200);

    serverClock.set(new Date(expiresAt));
    const expired = await guest.get('/api/session', { headers });
    expect(expired.status()).toBe(401);
    expect(await expired.json()).toEqual(await invalid.json());
  } finally {
    await guest.dispose();
  }
});

test('RES-07 rejects the saved administrator cookie at the deadline on the offers route', async ({
  request, playwright, apiURL, serverClock,
}) => {
  const expiresAt = serverClock.now().getTime() + 8 * 60 * 60_000;
  const login = await request.post('/api/session', { data: { email: adminEmail, password: demoPassword } });
  expect(login.status()).toBe(200);
  const [cookie] = (await request.storageState()).cookies;
  const headers = { cookie: `${cookie.name}=${cookie.value}` };

  const guest = await playwright.request.newContext({ baseURL: apiURL });
  try {
    serverClock.set(new Date(expiresAt - 1));
    const active = await guest.get('/api/admin/offers', { headers });
    expect(active.status()).toBe(200);
    expect((await active.json()).offers).toHaveLength(150);

    serverClock.set(new Date(expiresAt));
    const expired = await guest.get('/api/admin/offers', { headers });
    expect(expired.status()).toBe(401);
    expect(await expired.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });
  } finally {
    await guest.dispose();
  }
});
