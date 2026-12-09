import { createHmac, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { findUserCredentials, findUserIdentity } from './repository.ts';

export const sessionLifetimeMs = 8 * 60 * 60_000;

const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummySalt = Buffer.alloc(16);
const dummyDigest = Buffer.alloc(64);

async function matchesPassword(password: string, passwordHash: string | undefined) {
  const parts = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{128})$/i.exec(passwordHash ?? '');
  // Use the same key derivation even when the account is missing.
  const salt = parts ? Buffer.from(parts[1], 'hex') : dummySalt;
  const digest = parts ? Buffer.from(parts[2], 'hex') : dummyDigest;
  const candidate = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, digest.length, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
  return timingSafeEqual(candidate, digest) && parts !== null;
}

export function createSessionService(pool: Pool, secret: string, now: () => Date) {
  const signatureFor = (payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');

  return {
    async signIn(email: string, password: string) {
      const user = await findUserCredentials(pool, email);
      const validPassword = await matchesPassword(password, user?.passwordHash);
      if (!user || !validPassword) return null;

      const session = { userId: user.userId, role: user.role };
      const encodedId = Buffer.from(user.userId).toString('base64url');
      const payload = `${encodedId}.${now().getTime() + sessionLifetimeMs}`;
      return { session, token: `${payload}.${signatureFor(payload)}` };
    },

    async readSession(token: string | undefined) {
      if (!token) return null;
      const [encodedId, deadline, signature, extra] = token.split('.');
      if (!encodedId || !deadline || !signature || extra !== undefined) return null;

      const expected = Buffer.from(signatureFor(`${encodedId}.${deadline}`));
      const supplied = Buffer.from(signature);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;

      const expiresAt = Number(deadline);
      if (!Number.isSafeInteger(expiresAt) || now().getTime() >= expiresAt) return null;

      return findUserIdentity(pool, Buffer.from(encodedId, 'base64url').toString('utf8'));
    },
  };
}

export type SessionService = ReturnType<typeof createSessionService>;
