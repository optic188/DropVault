import express from 'express';
import type { CookieOptions, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { ApiError } from '../middleware/api-errors.ts';
import { requireSession, sessionCookieName } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import { sessionLifetimeMs } from './service.ts';
import type { SessionService } from './service.ts';

const signInSchema = z.object({ email: z.email(), password: z.string().min(1) });
const invalidSignInBody = () => new ApiError(400, 'VALIDATION_ERROR', 'Enter a valid email address and password.');

const json = express.json();
const parseSignInJson: RequestHandler = (request, response, next) => {
  json(request, response, error => next(error ? invalidSignInBody() : undefined));
};

export function createSessionRouter(sessions: SessionService, secure: boolean) {
  const router = express.Router();
  const cookieOptions: CookieOptions = { httpOnly: true, secure, sameSite: 'lax', path: '/api' };
  const authenticate = requireSession(sessions);

  router.use('/session', (_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/session', parseSignInJson, async (request, response) => {
    const body = signInSchema.safeParse(request.body);
    if (!body.success) throw invalidSignInBody();

    const result = await sessions.signIn(body.data.email, body.data.password);
    if (!result) throw new ApiError(401, 'INVALID_CREDENTIALS', 'The email or password is incorrect.');

    response.cookie(sessionCookieName, result.token, { ...cookieOptions, maxAge: sessionLifetimeMs });
    response.status(200).json(result.session);
  });

  router.get('/session', authenticate, (_request, response: Response<unknown, SessionLocals>) => {
    response.status(200).json(response.locals.session);
  });

  router.delete('/session', authenticate, (_request, response) => {
    response.clearCookie(sessionCookieName, cookieOptions);
    response.status(204).end();
  });

  return router;
}
