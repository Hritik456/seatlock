import { SESSION_TTL_SECONDS, signSession } from '@seatlock/core';
import type { Config, Pool, ResultSetHeader } from '@seatlock/core';
import { Router } from 'express';
import { z } from 'zod';
import { SESSION_COOKIE } from '../middleware/auth.js';

const guestBody = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(254).optional(),
});

export function authRoutes(config: Config, pool: Pool): Router {
  const router = Router();

  // Always creates a new user. An email never logs anyone into an existing one.
  router.post('/auth/guest', async (req, res) => {
    const { name, email } = guestBody.parse(req.body);
    const [result] = await pool.execute<ResultSetHeader>('INSERT INTO users (name, email) VALUES (?, ?)', [
      name,
      email ?? null,
    ]);
    const { token, expiresAt } = await signSession(result.insertId, config.SESSION_SECRET);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.APP_ENV === 'production',
      maxAge: SESSION_TTL_SECONDS * 1000,
    });
    // The token is only in the cookie, so page JavaScript can never read it.
    res.status(201).json({ id: result.insertId, name, expiresAt });
  });

  return router;
}
