import { ApiError, request } from './client';

export type SessionRole = 'player' | 'admin';

export interface Session {
  userId: string;
  role: SessionRole;
}

export interface Credentials {
  email: string;
  password: string;
}

const sessionPath = '/api/session';

export async function getSession(signal: AbortSignal): Promise<Session> {
  return readSession(await request(sessionPath, { signal }));
}

export async function createSession(credentials: Credentials): Promise<Session> {
  return readSession(await request(sessionPath, { method: 'POST', body: credentials }));
}

export async function deleteSession(): Promise<void> {
  await request(sessionPath, { method: 'DELETE' });
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'UNAUTHENTICATED';
}

async function readSession(response: Response): Promise<Session> {
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object'
    && 'userId' in payload && typeof payload.userId === 'string'
    && 'role' in payload && (payload.role === 'player' || payload.role === 'admin')) {
    return { userId: payload.userId, role: payload.role };
  }

  throw new Error('The server returned an invalid session.');
}
