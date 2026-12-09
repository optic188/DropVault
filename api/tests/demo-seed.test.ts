import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { applyMigrations } from '../src/db/migrate.ts';
import { startPostgres } from './postgres-fixture.ts';

test('a fresh demo has usable credentials, a varied catalog and complete serial ranges', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await Promise.all([
    applyMigrations(pool, { seedDemo: true }),
    applyMigrations(pool, { seedDemo: true }),
  ]);

  const { rows: accounts } = await pool.query<{ email: string; role: string; password_hash: string }>(
    'SELECT email, role, password_hash FROM users ORDER BY email',
  );
  assert.deepEqual(accounts.map(({ email, role }) => [email, role]), [
    ['admin@dropvault.test', 'admin'],
    ['player1@dropvault.test', 'player'],
    ['player2@dropvault.test', 'player'],
  ]);
  for (const { password_hash } of accounts) {
    const [format, salt, hash] = password_hash.split(':');
    assert.equal(format, 'scrypt-v1');
    assert.match(salt, /^[a-f0-9]{32}$/);
    const digest = scryptSync('DropVault-Demo!', Buffer.from(salt, 'hex'), 64, {
      N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024,
    });
    assert.equal(hash, digest.toString('hex'));
  }
  const catalog = await pool.query(`
    SELECT games.name, count(offers.id)::int AS offers, count(DISTINCT offers.category)::int AS categories
    FROM games LEFT JOIN offers ON offers.game_id = games.id GROUP BY games.id ORDER BY games.name
  `);
  assert.deepEqual(catalog.rows, ['Arena Legends', 'Neon Circuit', 'Starfall Frontier'].map(name => ({
    name, offers: 50, categories: 4,
  })));
  const invalidOffers = await pool.query(`
    SELECT offers.id FROM offers LEFT JOIN stocks ON stocks.offer_id = offers.id GROUP BY offers.id
    HAVING count(*) FILTER (WHERE stocks.stock_type = 'pooled') <> 1
        OR count(*) FILTER (WHERE stocks.stock_type = 'numbered') <> 1
  `);
  assert.equal(invalidOffers.rowCount, 0);
  const invalidStocks = await pool.query(`
    SELECT stocks.id FROM stocks LEFT JOIN stock_serials ON stock_serials.stock_id = stocks.id
    GROUP BY stocks.id
    HAVING CASE WHEN stocks.stock_type = 'numbered'
      THEN count(serial_number) <> stock_quantity OR min(serial_number) <> 1 OR max(serial_number) <> stock_quantity
      ELSE count(serial_number) <> 0 END
  `);
  assert.equal(invalidStocks.rowCount, 0);
  const windows = await pool.query(`
    SELECT count(DISTINCT drop_opens_at) FILTER
             (WHERE drop_opens_at BETWEEN now() AND now() + interval '5 minutes')::int AS opening_soon,
           count(*) FILTER (WHERE now() >= drop_opens_at AND now() < drop_ends_at)::int AS live
    FROM offers
  `);
  assert.equal(windows.rows[0].opening_soon, 2);
  assert.ok(windows.rows[0].live > 0);
});

test('an existing database can enable demo data once and retain changes on restart', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await applyMigrations(pool);
  assert.equal((await pool.query('SELECT id FROM users')).rowCount, 0);
  await pool.query("INSERT INTO games (id, name) VALUES ('custom-game', 'Existing game')");
  await applyMigrations(pool, { seedDemo: true });

  const first = await pool.query(`
    UPDATE offers SET name = 'Edited offer' WHERE id = 'demo-offer-001' RETURNING drop_opens_at
  `);
  assert.equal(first.rowCount, 1);
  const demoWindows = `
    SELECT id, drop_opens_at::text AS opens_at, drop_ends_at::text AS ends_at
    FROM offers WHERE id IN ('demo-offer-001', 'demo-offer-002') ORDER BY id
  `;
  const windowsBeforeRestart = await pool.query(demoWindows);
  await applyMigrations(pool, { seedDemo: true });
  assert.deepEqual((await pool.query(demoWindows)).rows, windowsBeforeRestart.rows);
  const edited = await pool.query("SELECT name, drop_opens_at FROM offers WHERE id = 'demo-offer-001'");
  assert.deepEqual(edited.rows, [{ name: 'Edited offer', drop_opens_at: first.rows[0].drop_opens_at }]);
  assert.deepEqual((await pool.query("SELECT name FROM games WHERE id = 'custom-game'")).rows,
    [{ name: 'Existing game' }]);
  assert.equal((await pool.query('SELECT id FROM offers')).rowCount, 150);
});
