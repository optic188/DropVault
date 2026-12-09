import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PaymentEvent } from './webhook.ts';

export type Checkout = {
  checkoutId: string; reservationId: string; status: string; checkoutUrl: string | null;
  amountMinor: string; active: boolean;
};

function keyHash(key: string) { return createHash('sha256').update(key).digest(); }

export async function lockKey(client: PoolClient, buyerId: string, key: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([buyerId, key])]);
}

export async function findCheckoutByKey(client: PoolClient, buyerId: string, key: string, now: Date) {
  const { rows } = await client.query<Checkout>(`
    SELECT c.id AS "checkoutId", c.reservation_id AS "reservationId", c.status,
      c.checkout_url AS "checkoutUrl", r.total_minor AS "amountMinor",
      r.status = 'active' AND r.expires_at > $3 AS active
    FROM checkout_idempotency_keys AS k JOIN checkouts AS c ON c.id = k.checkout_id
    JOIN reservations AS r ON r.id = c.reservation_id
    WHERE k.buyer_id = $1 AND k.key_hash = $2`, [buyerId, keyHash(key), now]);
  return rows[0];
}

export async function ownsReservation(client: PoolClient, reservationId: string, buyerId: string) {
  const result = await client.query('SELECT id FROM reservations WHERE id = $1 AND buyer_id = $2', [reservationId, buyerId]);
  return result.rowCount === 1;
}

export async function lockReservation(client: PoolClient, reservationId: string, buyerId?: string) {
  const { rows } = await client.query<{ status: string; beneficiaryId: string; recipientId: string | null; amount: string }>(`
    SELECT status, beneficiary_id AS "beneficiaryId", recipient_id AS "recipientId", total_minor AS amount FROM reservations
    WHERE id = $1 AND ($2::text IS NULL OR buyer_id = $2) FOR UPDATE`, [reservationId, buyerId ?? null]);
  return rows[0];
}

export async function isReservationActive(client: PoolClient, reservationId: string, now: Date) {
  const { rows } = await client.query<{ active: boolean }>(
    "SELECT status = 'active' AND expires_at > $2 AS active FROM reservations WHERE id = $1", [reservationId, now]);
  return rows[0].active;
}

export async function findInProgressCheckout(client: PoolClient, reservationId: string, amount: string) {
  const { rows } = await client.query<Checkout>(`
    SELECT id AS "checkoutId", reservation_id AS "reservationId", status, checkout_url AS "checkoutUrl",
      $2::text AS "amountMinor", true AS active FROM checkouts
    WHERE reservation_id = $1 AND status = 'in_progress' FOR UPDATE`, [reservationId, amount]);
  return rows[0];
}

export async function insertCheckout(client: PoolClient, checkoutId: string, reservationId: string, buyerId: string, now: Date) {
  await client.query(`INSERT INTO checkouts (id, reservation_id, buyer_id, provider_payment_id, created_at)
    VALUES ($1, $2, $3, $1, $4)`, [checkoutId, reservationId, buyerId, now]);
}

export async function insertKey(client: PoolClient, buyerId: string, key: string, checkoutId: string) {
  await client.query('INSERT INTO checkout_idempotency_keys (buyer_id, key_hash, checkout_id) VALUES ($1, $2, $3)',
    [buyerId, keyHash(key), checkoutId]);
}

export async function readCheckout(pool: Pool, buyerId: string, checkoutId: string) {
  const { rows } = await pool.query<{
    checkoutId: string; reservationId: string; status: string; checkoutUrl: string | null;
    orderId: string | null; refundStatus: string | null; amountMinor: string;
    reservationStatus: string; expiresAtMicros: string;
  }>(`
    SELECT c.id AS "checkoutId", c.reservation_id AS "reservationId", c.status,
      c.checkout_url AS "checkoutUrl", o.id AS "orderId", f.status AS "refundStatus",
      r.total_minor AS "amountMinor", r.status AS "reservationStatus",
      CASE WHEN isfinite(r.expires_at) THEN ((extract(epoch FROM r.expires_at) * 1000000)::numeric(24, 0))::text
           ELSE r.expires_at::text END AS "expiresAtMicros"
    FROM checkouts AS c JOIN reservations AS r ON r.id = c.reservation_id
    LEFT JOIN orders AS o ON o.checkout_id = c.id
    LEFT JOIN payment_refunds AS f ON f.provider_payment_id = c.provider_payment_id
    WHERE c.id = $1 AND c.buyer_id = $2`, [checkoutId, buyerId]);
  return rows[0];
}

export async function saveCheckoutUrl(pool: Pool, checkoutId: string, url: string) {
  await pool.query('UPDATE checkouts SET checkout_url = $2 WHERE id = $1 AND checkout_url IS NULL', [checkoutId, url]);
}

export async function findPayment(client: PoolClient, paymentId: string) {
  const { rows } = await client.query<{ checkoutId: string; reservationId: string }>(`
    SELECT id AS "checkoutId", reservation_id AS "reservationId" FROM checkouts WHERE provider_payment_id = $1`, [paymentId]);
  return rows[0];
}

export async function lockCheckout(client: PoolClient, checkoutId: string) {
  const { rows } = await client.query<{ status: string }>('SELECT status FROM checkouts WHERE id = $1 FOR UPDATE', [checkoutId]);
  return rows[0];
}

export async function insertEvent(client: PoolClient, event: PaymentEvent, now: Date) {
  const result = await client.query(`
    INSERT INTO payment_webhook_events (event_id, provider_payment_id, event_type, outcome, received_at)
    VALUES ($1, $2, $3, 'processing', $4) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
  [event.eventId, event.providerPaymentId, event.type, now]);
  return result.rowCount === 1;
}

export async function readRefundStatus(client: PoolClient, paymentId: string) {
  const { rows } = await client.query<{ status: string }>('SELECT status FROM payment_refunds WHERE provider_payment_id = $1', [paymentId]);
  return rows[0]?.status;
}

export async function findReservationOrder(client: PoolClient, reservationId: string) {
  const { rows } = await client.query<{ checkoutId: string }>('SELECT checkout_id AS "checkoutId" FROM orders WHERE reservation_id = $1', [reservationId]);
  return rows[0];
}

export async function setCheckoutStatus(client: PoolClient, checkoutId: string, status: 'failed' | 'expired' | 'confirmed') {
  await client.query('UPDATE checkouts SET status = $2 WHERE id = $1', [checkoutId, status]);
}

export async function setReservationStatus(client: PoolClient, reservationId: string, status: 'expired' | 'confirmed') {
  await client.query('UPDATE reservations SET status = $2 WHERE id = $1', [reservationId, status]);
}

export async function insertOrderAndReceipt(client: PoolClient, orderId: string, reservationId: string, checkoutId: string, ownerId: string, now: Date) {
  await client.query('INSERT INTO orders (id, reservation_id, checkout_id, owner_id, purchased_at) VALUES ($1, $2, $3, $4, $5)',
    [orderId, reservationId, checkoutId, ownerId, now]);
  await client.query('INSERT INTO receipts (order_id) VALUES ($1)', [orderId]);
}

export async function insertPendingRefund(client: PoolClient, paymentId: string, now: Date) {
  await client.query(`INSERT INTO payment_refunds (provider_payment_id, status, created_at)
    VALUES ($1, 'pending', $2) ON CONFLICT (provider_payment_id) DO NOTHING`, [paymentId, now]);
}

export async function setEventOutcome(client: PoolClient, eventId: string, outcome: string) {
  await client.query('UPDATE payment_webhook_events SET outcome = $2 WHERE event_id = $1', [eventId, outcome]);
}

export async function beginRefundAttempt(pool: Pool, paymentId: string) {
  const result = await pool.query(`UPDATE payment_refunds SET status = 'pending'
    WHERE provider_payment_id = $1 AND status <> 'succeeded' RETURNING provider_payment_id`, [paymentId]);
  return result.rowCount === 1;
}

export async function markRefundSucceeded(pool: Pool, paymentId: string, refundId: string) {
  await pool.query(`UPDATE payment_refunds SET status = 'succeeded', provider_refund_id = $2
    WHERE provider_payment_id = $1 AND status <> 'succeeded'`, [paymentId, refundId]);
}

export async function markRefundFailed(pool: Pool, paymentId: string) {
  await pool.query("UPDATE payment_refunds SET status = 'failed' WHERE provider_payment_id = $1 AND status <> 'succeeded'", [paymentId]);
}
