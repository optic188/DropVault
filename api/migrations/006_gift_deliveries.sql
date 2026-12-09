-- The demo inbox is local and durable. The order owner is the only API reader.
CREATE TABLE gift_deliveries (
  order_id text PRIMARY KEY REFERENCES gift_claims (order_id),
  claim_token text NOT NULL CHECK (claim_token ~ '^[A-Za-z0-9_-]{43}$')
);
