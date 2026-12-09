import type { Pool } from 'pg';

export type UserRole = 'player' | 'admin';
export type UserIdentity = { userId: string; role: UserRole };
type UserCredentials = UserIdentity & { passwordHash: string };

export async function findUserCredentials(pool: Pool, email: string): Promise<UserCredentials | null> {
  const { rows } = await pool.query<UserCredentials>(`
    SELECT id AS "userId", role, password_hash AS "passwordHash"
    FROM users WHERE lower(email) = lower($1)
  `, [email]);
  return rows[0] ?? null;
}

export async function findUserIdentity(pool: Pool, userId: string): Promise<UserIdentity | null> {
  const { rows } = await pool.query<UserIdentity>('SELECT id AS "userId", role FROM users WHERE id = $1', [userId]);
  return rows[0] ?? null;
}
