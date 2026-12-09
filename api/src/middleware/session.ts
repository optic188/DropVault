import type { NextFunction, Request, Response } from 'express';
import type { UserIdentity, UserRole } from '../users/repository.ts';
import type { SessionService } from '../users/service.ts';
import { ApiError } from './api-errors.ts';

export const sessionCookieName = 'dropvault_session';

export type SessionLocals = { session: UserIdentity };

export function requireSession(sessions: SessionService, role?: UserRole) {
  return async (request: Request, response: Response<unknown, SessionLocals>, next: NextFunction) => {
    const cookiePrefix = `${sessionCookieName}=`;
    const token = request.headers.cookie?.split(';')
      .map(cookie => cookie.trim())
      .find(cookie => cookie.startsWith(cookiePrefix))
      ?.slice(cookiePrefix.length);
    const session = await sessions.readSession(token);

    if (!session) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    if (role && session.role !== role) throw new ApiError(403, 'FORBIDDEN', 'You cannot access this resource.');

    response.locals.session = session;
    next();
  };
}
