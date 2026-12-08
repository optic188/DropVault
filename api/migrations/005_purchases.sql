CREATE TABLE orders (
  id text PRIMARY KEY,
  reservation_id text NOT NULL UNIQUE,
  checkout_id text NOT NULL,
  owner_id text NOT NULL,
  purchased_at timestamptz NOT NULL,
  FOREIGN KEY (reservation_id, checkout_id) REFERENCES checkouts (reservation_id, id),
  FOREIGN KEY (reservation_id, owner_id) REFERENCES reservations (id, beneficiary_id)
);

CREATE INDEX orders_purchases_idx ON orders (owner_id, purchased_at DESC);

CREATE TABLE receipts (
  order_id text PRIMARY KEY REFERENCES orders (id),
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid()
);

CREATE TABLE gift_claims (
  order_id text PRIMARY KEY REFERENCES orders (id),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  CHECK (expires_at > issued_at),
  CHECK (claimed_at >= issued_at AND claimed_at < expires_at)
);
