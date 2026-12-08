CREATE TABLE reservations (
  id text PRIMARY KEY,
  buyer_id text NOT NULL REFERENCES users (id),
  recipient_id text REFERENCES users (id),
  beneficiary_id text GENERATED ALWAYS AS (COALESCE(recipient_id, buyer_id)) STORED NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'confirmed')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor BETWEEN 0 AND 9007199254740991),
  CHECK (expires_at > created_at),
  UNIQUE (id, buyer_id),
  UNIQUE (id, beneficiary_id)
);

CREATE INDEX reservations_quota_idx ON reservations (beneficiary_id, status, expires_at);
CREATE INDEX reservations_expiry_idx ON reservations (expires_at) WHERE status = 'active';

CREATE TABLE reservation_items (
  reservation_id text NOT NULL REFERENCES reservations (id),
  stock_id text NOT NULL,
  stock_type text NOT NULL,
  quantity integer,
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (reservation_id, stock_id),
  FOREIGN KEY (stock_id, stock_type) REFERENCES stocks (id, stock_type),
  CHECK ((stock_type = 'pooled' AND quantity IS NOT NULL AND quantity > 0)
      OR (stock_type = 'numbered' AND quantity IS NULL))
);

CREATE INDEX reservation_items_stock_id_idx ON reservation_items (stock_id);

CREATE TABLE reservation_item_serials (
  reservation_id text NOT NULL,
  stock_id text NOT NULL,
  serial_number integer NOT NULL,
  released_at timestamptz,
  PRIMARY KEY (reservation_id, stock_id, serial_number),
  FOREIGN KEY (reservation_id, stock_id) REFERENCES reservation_items (reservation_id, stock_id),
  FOREIGN KEY (stock_id, serial_number) REFERENCES stock_serials (stock_id, serial_number)
);

-- Release an expired hold inside the reservation transaction. A confirmed sale keeps its claim.
CREATE UNIQUE INDEX reservation_item_serials_occupied_key
  ON reservation_item_serials (stock_id, serial_number) WHERE released_at IS NULL;
