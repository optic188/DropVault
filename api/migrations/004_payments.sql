CREATE TABLE checkouts (
  id text PRIMARY KEY,
  reservation_id text NOT NULL,
  buyer_id text NOT NULL,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'failed', 'confirmed', 'expired')),
  provider_payment_id text UNIQUE,
  checkout_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (reservation_id, buyer_id) REFERENCES reservations (id, buyer_id),
  UNIQUE (buyer_id, id),
  UNIQUE (reservation_id, id)
);

CREATE UNIQUE INDEX checkouts_in_progress_key ON checkouts (reservation_id) WHERE status = 'in_progress';

CREATE TABLE checkout_idempotency_keys (
  buyer_id text NOT NULL,
  key_hash bytea NOT NULL CHECK (octet_length(key_hash) = 32),
  checkout_id text NOT NULL,
  PRIMARY KEY (buyer_id, key_hash),
  FOREIGN KEY (buyer_id, checkout_id) REFERENCES checkouts (buyer_id, id)
);

CREATE TABLE payment_webhook_events (
  event_id text PRIMARY KEY,
  provider_payment_id text NOT NULL REFERENCES checkouts (provider_payment_id),
  event_type text NOT NULL CHECK (event_type IN ('succeeded', 'failed')),
  outcome text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_webhook_events_history_idx ON payment_webhook_events (provider_payment_id, received_at);

CREATE TABLE payment_refunds (
  provider_payment_id text PRIMARY KEY REFERENCES checkouts (provider_payment_id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider_refund_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
