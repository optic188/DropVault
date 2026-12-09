import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { inTransaction } from '../db/transaction.ts';
import { ApiError } from '../middleware/api-errors.ts';
import { listPlayerPurchases } from '../purchases/service.ts';
import { consumeGiftClaim, insertGiftClaim, lockGiftClaim, readGiftInbox } from './repository.ts';

export async function issueGiftClaim(client: PoolClient, orderId: string, issuedAt: Date) {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest();
  const expiresAt = new Date(issuedAt.getTime() + 24 * 60 * 60_000);
  try {
    await insertGiftClaim(client, orderId, digest, token, issuedAt, expiresAt);
  } catch {
    // PostgreSQL diagnostics can include the row containing a delivery token.
    throw new Error('Could not create gift delivery.');
  }
}

export async function listGiftInbox(pool: Pool, ownerId: string, now: () => Date) {
  const rows = await readGiftInbox(pool, ownerId);
  const timestampMicros = BigInt(now().getTime()) * 1_000n;
  return rows.filter(row => row.expiresAtMicros === 'infinity' ||
    (row.expiresAtMicros !== '-infinity' && BigInt(row.expiresAtMicros) > timestampMicros))
    .map(row => ({ orderId: row.orderId, claimPath: `/gifts/claim#token=${row.token}`,
    expiresAt: row.expiresAt.replace(/(\.\d{3})000Z$/, '$1Z') }));
}

export async function claimGift(pool: Pool, now: () => Date, ownerId: string, token: string) {
  const digest = createHash('sha256').update(token).digest();
  return inTransaction(pool, async client => {
    const claim = await lockGiftClaim(client, ownerId, digest);
    if (!claim || !await consumeGiftClaim(client, claim.orderId, now())) {
      throw new ApiError(404, 'GIFT_CLAIM_UNAVAILABLE', 'Gift claim is unavailable.');
    }
    const purchases = await listPlayerPurchases(client, ownerId, claim.orderId);
    if (!purchases[0]) throw new Error('Gift purchase is missing.');
    return purchases[0];
  });
}
