-- Public demo credentials are listed in README.md. Each account has its own scrypt salt.
INSERT INTO users (id, role, email, password_hash) VALUES
  ('demo-player-1', 'player', 'player1@dropvault.test',
   'scrypt-v1:fada4377c5e6b62cbf2ad55748d260cc:b1501693c2129724a9cf1a36cd7ca1e327edabff85b194c1c07fc6a766f4996d22852e0fcc25d1d50989a75fb8c5a1bb17368ba3e7d78f4de5758e19ad9528f9'),
  ('demo-player-2', 'player', 'player2@dropvault.test',
   'scrypt-v1:eb52350f4f85b865f4ee54f724a814c1:2d1a5fe5f62b4ab909275352ed9ac137483bdc335344af74396f6d874f763c79baca08d2f885792508d0cbc32b437eab7c50549d670328df467d3300dd8ba501'),
  ('demo-admin', 'admin', 'admin@dropvault.test',
   'scrypt-v1:8657af5ae6567350136bc3c63e2f0449:418ab6f0b8e181813b5bf47594833e692af9990c6adb4e07efaf2883c9a28c5f8c2836fec64bba2ed7f2e4d520aee2b152efb92069e5bbd529a8fab5eba35bc1');

INSERT INTO games (id, name) VALUES
  ('demo-arena', 'Arena Legends'),
  ('demo-circuit', 'Neon Circuit'),
  ('demo-frontier', 'Starfall Frontier');

-- Each game has five collections of ten offers, each with a stable public ID.
-- Use the seed statement time, not the transaction start before a possible lock wait.
WITH seed_clock AS (
  SELECT date_trunc('milliseconds', statement_timestamp()) AS started_at
), games_and_collections (game_id, first_offer, collections) AS (
  VALUES
    ('demo-arena', 1, ARRAY['Ember Keep', 'Frostwatch', 'Glass Citadel', 'Storm Guard', 'Iron Crown']),
    ('demo-circuit', 51, ARRAY['Night Run', 'Chrome Rush', 'Afterglow', 'Redline', 'Signal Drift']),
    ('demo-frontier', 101, ARRAY['First Light', 'Deep Orbit', 'Lunar Tide', 'Solar Wind', 'Last Horizon'])
), products (number, name, category, price_minor, player_limit) AS (
  VALUES
    (1, 'Starter Credits', 'currency pack', 299, 5),
    (2, 'Scout Skin', 'skin', 499, 2),
    (3, 'Field Kit', 'bundle', 799, 3),
    (4, 'Season Pass', 'battle pass', 999, 1),
    (5, 'Vault Credits', 'currency pack', 1299, 3),
    (6, 'Champion Skin', 'skin', 1499, 2),
    (7, 'Collector Set', 'bundle', 1999, 2),
    (8, 'Elite Pass', 'battle pass', 2499, 1),
    (9, 'Signature Skin', 'skin', 2999, 1),
    (10, 'Founders Bundle', 'bundle', 3999, 1)
), catalog AS (
  SELECT first_offer + (collection.position - 1) * 10 + products.number - 1 AS offer_number,
         game_id, concat_ws(' ', collection.name, products.name) AS name,
         category, price_minor, player_limit
  FROM games_and_collections
  CROSS JOIN LATERAL unnest(collections) WITH ORDINALITY AS collection(name, position)
  CROSS JOIN products
), scheduled AS (
  SELECT catalog.*, seed_clock.started_at + CASE
    WHEN offer_number = 1 THEN interval '1 minute'
    WHEN offer_number = 2 THEN interval '3 minutes'
    WHEN offer_number % 10 = 0 THEN interval '-14 days'
    WHEN offer_number % 5 = 0 THEN interval '1 day'
    ELSE interval '-1 day'
  END AS opens_at
  FROM catalog CROSS JOIN seed_clock
), seeded_offers AS (
  INSERT INTO offers (id, game_id, name, category, price_minor, per_player_limit, drop_opens_at, drop_ends_at)
  SELECT 'demo-offer-' || lpad(offer_number::text, 3, '0'), game_id, name, category, price_minor,
         player_limit, opens_at, opens_at + interval '7 days'
  FROM scheduled
  RETURNING id
), seeded_stocks AS (
  INSERT INTO stocks (id, offer_id, stock_type, stock_quantity)
  SELECT seeded_offers.id || '-' || card.stock_type, seeded_offers.id, card.stock_type, card.quantity
  FROM seeded_offers CROSS JOIN (VALUES ('pooled', 50), ('numbered', 10)) AS card(stock_type, quantity)
  RETURNING id, stock_type, stock_quantity
)
INSERT INTO stock_serials (stock_id, serial_number)
SELECT id, serial_number
FROM seeded_stocks CROSS JOIN LATERAL generate_series(1, stock_quantity) AS serials(serial_number)
WHERE stock_type = 'numbered';
