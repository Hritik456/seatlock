import { HttpError, verifySession } from '@seatlock/core';
import type { RequestHandler, Response } from 'express';

export const SESSION_COOKIE = 'seatlock_session';

/** Browsers send the cookie. Scripts and load tests send a Bearer token, which wins if both are present. */
export function requireSession(secret: string): RequestHandler {
  return async (req, res, next) => {
    const header = req.get('authorization');
    const token: unknown = header ? /^Bearer (\S+)$/i.exec(header)?.[1] : req.cookies?.[SESSION_COOKIE];
    const userId = typeof token === 'string' ? await verifySession(token, secret) : null;
    if (userId === null) throw new HttpError(401, 'UNAUTHENTICATED', 'A valid session is required');
    res.locals.userId = userId;
    next();
  };
}

/** Only call this after requireSession. */
export const sessionUserId = (res: Response): number => res.locals.userId as number;
