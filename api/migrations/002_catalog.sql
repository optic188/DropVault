CREATE TABLE games (
  id text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE offers (
  id text PRIMARY KEY,
  game_id text NOT NULL REFERENCES games (id),
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('currency pack', 'skin', 'bundle', 'battle pass')),
  price_minor bigint NOT NULL CHECK (price_minor BETWEEN 0 AND 9007199254740991),
  drop_opens_at timestamptz NOT NULL,
  drop_ends_at timestamptz NOT NULL,
  per_player_limit integer NOT NULL CHECK (per_player_limit > 0),
  CHECK (drop_ends_at > drop_opens_at)
);

CREATE INDEX offers_game_id_idx ON offers (game_id);
CREATE INDEX offers_opening_idx ON offers (drop_opens_at);

CREATE TABLE stocks (
  id text PRIMARY KEY,
  offer_id text NOT NULL REFERENCES offers (id),
  stock_type text NOT NULL CHECK (stock_type IN ('pooled', 'numbered')),
  stock_quantity integer NOT NULL CHECK (stock_quantity > 0),
  UNIQUE (id, stock_type)
);

CREATE INDEX stocks_offer_id_idx ON stocks (offer_id);

CREATE TABLE stock_serials (
  stock_id text NOT NULL,
  stock_type text GENERATED ALWAYS AS ('numbered'::text) STORED,
  serial_number integer NOT NULL CHECK (serial_number > 0),
  PRIMARY KEY (stock_id, serial_number),
  FOREIGN KEY (stock_id, stock_type) REFERENCES stocks (id, stock_type)
);
