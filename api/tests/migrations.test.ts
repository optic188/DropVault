import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyMigrations } from '../src/db/migrate.ts';
import { startPostgres } from './postgres-fixture.ts';

async function insertCatalog(pool: Pool) {
  await pool.query(`
    INSERT INTO games (id, name) VALUES ('game_1', 'Arena Legends');
    INSERT INTO offers (id, game_id, name, category, price_minor, drop_opens_at, drop_ends_at, per_player_limit)
    VALUES ('offer_1', 'game_1', 'Legendary Skins', 'skin', 1499, '2026-12-08T10:00:00Z', '2026-12-09T10:00:00Z', 2);
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
    VALUES ('stock_1', 'offer_1', 'pooled', 5), ('stock_2', 'offer_1', 'numbered', 2);
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('stock_2', 1), ('stock_2', 2);
  `);
}

async function insertReservations(pool: Pool) {
  await pool.query(`
    INSERT INTO users (id, email, password_hash, role)
    VALUES ('buyer', 'buyer@example.test', 'fixture-hash', 'player'),
      ('recipient', 'recipient@example.test', 'fixture-hash', 'player');
    INSERT INTO reservations (id, buyer_id, recipient_id, created_at, expires_at, total_minor)
    VALUES ('r1', 'buyer', 'recipient', '2026-12-08T10:00:00Z', '2026-12-08T10:07:00Z', 2998),
      ('r2', 'recipient', NULL, '2026-12-08T10:01:00Z', '2026-12-08T10:08:00Z', 1499);
    INSERT INTO reservation_items (reservation_id, stock_id, stock_type, quantity, unit_price_minor)
    VALUES ('r1', 'stock_1', 'pooled', 1, 1499), ('r1', 'stock_2', 'numbered', NULL, 1499),
      ('r2', 'stock_2', 'numbered', NULL, 1499);
  `);
}

async function insertLegacyGift(pool: Pool) {
  await insertCatalog(pool);
  await insertReservations(pool);
  await pool.query(`
    INSERT INTO checkouts (id, reservation_id, buyer_id, status, provider_payment_id)
    VALUES ('legacy_checkout', 'r1', 'buyer', 'confirmed', 'legacy_payment');
    UPDATE reservations SET status = 'confirmed' WHERE id = 'r1';
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
    VALUES ('legacy_order', 'r1', 'legacy_checkout', 'recipient', '2026-12-08T10:06:00Z');
    INSERT INTO receipts (order_id) VALUES ('legacy_order');
    INSERT INTO gift_claims (order_id, token_hash, issued_at, expires_at)
    VALUES ('legacy_order', decode(repeat('ab', 32), 'hex'), '2026-12-08T10:06:00Z', '2026-12-09T10:06:00Z')
  `);
}

test('fresh migrations enforce catalog relationships', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await applyMigrations(pool);
  await insertCatalog(pool);

  await assert.rejects(pool.query(`
    INSERT INTO stocks (id, offer_id, stock_type, stock_quantity) VALUES ('orphan', 'missing', 'pooled', 5)
  `), { code: '23503' });
  await assert.rejects(pool.query(`
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('stock_1', 1)
  `), { code: '23503' });
  await assert.rejects(pool.query(`
    INSERT INTO stock_serials (stock_id, serial_number) VALUES ('stock_2', 1)
  `), { code: '23505' });
});

test('catalog upgrade preserves data and enforces exclusive serial holds', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  const catalogMigrations = ['001_users.sql', '002_catalog.sql'];
  await pool.query('CREATE TABLE schema_changes (name text PRIMARY KEY)');
  for (const file of catalogMigrations) {
    await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    await pool.query('INSERT INTO schema_changes (name) VALUES ($1)', [file]);
  }
  await insertCatalog(pool);

  await Promise.all([applyMigrations(pool), applyMigrations(pool)]);
  const games = await pool.query('SELECT id, name FROM games');
  assert.deepEqual(games.rows, [{ id: 'game_1', name: 'Arena Legends' }]);
  await insertReservations(pool);

  await pool.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES ('r1', 'stock_2', 1)
  `);
  await assert.rejects(pool.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES ('r2', 'stock_2', 1)
  `), { code: '23505', constraint: 'reservation_item_serials_occupied_key' });
  await assert.rejects(pool.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES ('r2', 'stock_2', 3)
  `), { code: '23503' });

  await pool.query(`
    UPDATE reservations SET status = 'expired' WHERE id = 'r1';
    UPDATE reservation_item_serials SET released_at = '2026-12-08T10:07:00Z' WHERE reservation_id = 'r1';
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number) VALUES ('r2', 'stock_2', 1);
  `);
  const selections = await pool.query(`
    SELECT reservation_id, released_at IS NULL AS occupied
    FROM reservation_item_serials ORDER BY reservation_id
  `);
  assert.deepEqual(selections.rows, [
    { reservation_id: 'r1', occupied: false },
    { reservation_id: 'r2', occupied: true },
  ]);
});

test('checkout keys, webhooks, and receipts belong to the correct purchase', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await applyMigrations(pool);
  await insertCatalog(pool);
  await insertReservations(pool);
  await pool.query(`
    INSERT INTO reservation_item_serials (reservation_id, stock_id, serial_number)
    VALUES ('r1', 'stock_2', 1), ('r2', 'stock_2', 2);
    INSERT INTO checkouts (id, reservation_id, buyer_id, provider_payment_id)
    VALUES ('c1', 'r1', 'buyer', 'payment_1'), ('c2', 'r2', 'recipient', 'payment_2');
  `);

  await assert.rejects(pool.query(`
    INSERT INTO checkouts (id, reservation_id, buyer_id, status) VALUES ('foreign', 'r1', 'recipient', 'failed')
  `), { code: '23503' });
  await assert.rejects(pool.query(`
    INSERT INTO checkouts (id, reservation_id, buyer_id) VALUES ('duplicate', 'r1', 'buyer')
  `), { code: '23505', constraint: 'checkouts_in_progress_key' });

  const keyHash = Buffer.alloc(32, 1);
  const otherKeyHash = Buffer.alloc(32, 2);
  await pool.query(`
    INSERT INTO checkout_idempotency_keys (buyer_id, key_hash, checkout_id)
    VALUES ('buyer', $1, 'c1'), ('buyer', $2, 'c1'), ('recipient', $1, 'c2')
  `, [keyHash, otherKeyHash]);
  await assert.rejects(pool.query(`
    INSERT INTO checkout_idempotency_keys (buyer_id, key_hash, checkout_id) VALUES ('recipient', $1, 'c1')
  `, [Buffer.alloc(32, 3)]), { code: '23503' });

  await pool.query(`
    INSERT INTO payment_webhook_events (event_id, provider_payment_id, event_type, outcome)
    VALUES ('event_1', 'payment_1', 'succeeded', 'confirmed');
    UPDATE reservations SET status = 'confirmed' WHERE id = 'r1';
    UPDATE checkouts SET status = 'confirmed' WHERE id = 'c1';
  `);
  await assert.rejects(pool.query(`
    INSERT INTO payment_webhook_events (event_id, provider_payment_id, event_type, outcome)
    VALUES ('event_1', 'payment_1', 'succeeded', 'confirmed')
  `), { code: '23505' });

  for (const [checkoutId, ownerId] of [['c2', 'recipient'], ['c1', 'buyer']]) {
    await assert.rejects(pool.query(`
      INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
      VALUES ('bad_order', 'r1', $1, $2, '2026-12-08T10:06:00Z')
    `, [checkoutId, ownerId]), { code: '23503' });
  }
  await pool.query(`
    INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at)
    VALUES ('order_1', 'r1', 'c1', 'recipient', '2026-12-08T10:06:00Z');
    INSERT INTO receipts (order_id) VALUES ('order_1');
    INSERT INTO gift_claims (order_id, token_hash, issued_at, expires_at)
    VALUES ('order_1', decode(repeat('ab', 32), 'hex'), '2026-12-08T10:06:00Z', '2026-12-09T10:06:00Z');
    UPDATE reservations SET status = 'expired' WHERE id = 'r2';
    UPDATE reservation_item_serials SET released_at = '2026-12-08T10:08:00Z' WHERE reservation_id = 'r2';
    UPDATE checkouts SET status = 'expired' WHERE id = 'c2';
    INSERT INTO payment_refunds (provider_payment_id) VALUES ('payment_2');
  `);
  await assert.rejects(pool.query(`
    INSERT INTO payment_refunds (provider_payment_id) VALUES ('payment_2')
  `), { code: '23505' });

  const purchase = await pool.query<{ buyer_id: string; receipt_id: string }>(`
    SELECT reservations.buyer_id, receipts.id AS receipt_id
    FROM orders
    JOIN reservations ON reservations.id = orders.reservation_id
    JOIN receipts ON receipts.order_id = orders.id
    JOIN gift_claims ON gift_claims.order_id = orders.id
    WHERE orders.owner_id = 'recipient'
  `);
  assert.equal(purchase.rowCount, 1);
  assert.equal(purchase.rows[0].buyer_id, 'buyer');
  assert.match(purchase.rows[0].receipt_id, /^[0-9a-f-]{36}$/);
});

test('fresh gift-delivery schema keeps one inbox row per existing claim', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await applyMigrations(pool);
  await insertLegacyGift(pool);
  await pool.query('INSERT INTO gift_deliveries (order_id, claim_token) VALUES ($1, $2)', ['legacy_order', 'a'.repeat(43)]);
  await assert.rejects(pool.query('INSERT INTO gift_deliveries (order_id, claim_token) VALUES ($1, $2)',
    ['legacy_order', 'b'.repeat(43)]), { code: '23505' });
  await assert.rejects(pool.query('INSERT INTO gift_deliveries (order_id, claim_token) VALUES ($1, $2)',
    ['missing', 'c'.repeat(43)]), { code: '23503' });
  const { rows } = await pool.query('SELECT order_id FROM gift_deliveries');
  assert.deepEqual(rows, [{ order_id: 'legacy_order' }]);
});

test('gift-delivery migration upgrades and preserves existing orders, receipts and claims', async t => {
  const { pool, close } = await startPostgres();
  t.after(close);
  await pool.query('CREATE TABLE schema_changes (name text PRIMARY KEY)');
  for (const file of ['001_users.sql', '002_catalog.sql', '003_reservations.sql', '004_payments.sql', '005_purchases.sql']) {
    await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    await pool.query('INSERT INTO schema_changes (name) VALUES ($1)', [file]);
  }
  await insertLegacyGift(pool);
  const before = await pool.query('SELECT id FROM receipts WHERE order_id = $1', ['legacy_order']);
  await Promise.all([applyMigrations(pool), applyMigrations(pool)]);
  const after = await pool.query('SELECT id FROM receipts WHERE order_id = $1', ['legacy_order']);
  assert.deepEqual(after.rows, before.rows);
  const claim = await pool.query('SELECT order_id FROM gift_claims WHERE order_id = $1', ['legacy_order']);
  assert.equal(claim.rowCount, 1);
  await pool.query('INSERT INTO gift_deliveries (order_id, claim_token) VALUES ($1, $2)', ['legacy_order', 'd'.repeat(43)]);
  assert.equal((await pool.query('SELECT order_id FROM gift_deliveries')).rowCount, 1);
});
