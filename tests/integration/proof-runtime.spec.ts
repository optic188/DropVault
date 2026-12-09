import { applyMigrations } from '../../api/src/db/migrate.ts';
import { parse as parsePostgresURL } from 'pg-connection-string';
import type { Pool } from 'pg';
import { expect, test } from '../fixtures.ts';
import { proofDatabaseConnection } from '../proof-runtime.ts';

if (process.env.DROPVAULT_PROOF_RUNTIME === '1') {
  test('RUN-02 proof runtime acknowledges clock changes before HTTP', async ({ database, request, serverClock }) => {
    await applyMigrations(database, { seedDemo: true });
    const instant = new Date('2026-12-08T10:01:23.456Z');
    const acknowledgement = serverClock.set(instant);
    expect(acknowledgement).toBeInstanceOf(Promise);
    await acknowledgement;
    expect((await request.post('/api/session', { data: {
      email: 'player1@dropvault.test', password: 'DropVault-Demo!',
    } })).status()).toBe(200);
    const catalog = await request.get('/api/offers');
    expect(catalog.status()).toBe(200);
    expect(catalog.headers()['x-dropvault-server-time']).toBe(instant.toISOString());
  });

  test('RUN-02 embedded database URL preserves its Unix socket and test database', async () => {
    const database = 'dropvault_test_aaaaaaaaaaaaaaaaaaaaaaaa';
    const pool = {
      options: { host: '/tmp/proof socket', port: 5432, user: 'test-user', password: 'fixture-pass' },
      query: async () => ({ rows: [{ name: database }] }),
    } as unknown as Pool;
    const result = await proofDatabaseConnection(pool);
    const parsed = parsePostgresURL(result.connectionString);
    expect(result.database).toBe(database);
    expect(parsed).toMatchObject({ host: '/tmp/proof socket', port: '5432',
      user: 'test-user', password: 'fixture-pass', database });
  });
}
