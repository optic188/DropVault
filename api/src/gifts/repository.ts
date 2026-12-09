import type { Pool, PoolClient } from 'pg';
import { utcIsoTimestamp } from '../db/time.ts';

export async function insertGiftClaim(client: PoolClient, orderId: string, digest: Buffer, token: string, issuedAt: Date, expiresAt: Date) {
  await client.query('INSERT INTO gift_claims (order_id, token_hash, issued_at, expires_at) VALUES ($1, $2, $3, $4)',
    [orderId, digest, issuedAt, expiresAt]);
  await client.query('INSERT INTO gift_deliveries (order_id, claim_token) VALUES ($1, $2)', [orderId, token]);
}

export async function readGiftInbox(pool: Pool, ownerId: string) {
  const { rows } = await pool.query<{ orderId: string; token: string; expiresAt: string; expiresAtMicros: string }>(`
    SELECT orders.id AS "orderId", gift_deliveries.claim_token AS token,
      ${utcIsoTimestamp('gift_claims.expires_at')} AS "expiresAt",
      CASE WHEN isfinite(gift_claims.expires_at)
        THEN ((extract(epoch FROM gift_claims.expires_at) * 1000000)::numeric(24, 0))::text
        ELSE gift_claims.expires_at::text END AS "expiresAtMicros"
    FROM gift_claims JOIN gift_deliveries ON gift_deliveries.order_id = gift_claims.order_id
    JOIN orders ON orders.id = gift_claims.order_id
    WHERE orders.owner_id = $1 AND gift_claims.claimed_at IS NULL
    ORDER BY gift_claims.issued_at DESC, orders.id`, [ownerId]);
  return rows;
}

export async function lockGiftClaim(client: PoolClient, ownerId: string, digest: Buffer) {
  const { rows } = await client.query<{ orderId: string }>(`
    SELECT gift_claims.order_id AS "orderId" FROM gift_claims
    JOIN orders ON orders.id = gift_claims.order_id
    WHERE gift_claims.token_hash = $1 AND orders.owner_id = $2 FOR UPDATE OF gift_claims`, [digest, ownerId]);
  return rows[0];
}

export async function consumeGiftClaim(client: PoolClient, orderId: string, now: Date) {
  const result = await client.query(`UPDATE gift_claims SET claimed_at = $2
    WHERE order_id = $1 AND claimed_at IS NULL AND issued_at <= $2 AND expires_at > $2 RETURNING order_id`, [orderId, now]);
  return result.rowCount === 1;
}
