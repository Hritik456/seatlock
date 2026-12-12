import { HoldService, HttpError } from '@seatlock/core';
import type { Config, HoldTrace, Pool, Redis } from '@seatlock/core';
import { Router } from 'express';
import { z } from 'zod';
import { requireSession, sessionUserId } from '../middleware/auth.js';
import { idParam } from '../params.js';

const holdBody = z.object({
  seatIds: z
    .array(z.number().int().positive())
    .min(1)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, 'must be distinct'),
});

// It becomes part of a Redis key and of an ASCII column, so only plain characters are allowed.
const idempotencyKey = z
  .string('is required')
  .regex(/^[A-Za-z0-9_-]{8,128}$/, 'must be 8 to 128 characters: letters, digits, "_" or "-"');
const holdHeaders = z.object({ 'Idempotency-Key': idempotencyKey });

export function holdRoutes(config: Config, pool: Pool, redis: Redis): Router {
  const router = Router();
  const holds = new HoldService({ pool, redis, holdTtlSeconds: config.HOLD_TTL_SECONDS });

  router.post('/events/:id/holds', requireSession(config.SESSION_SECRET), async (req, res) => {
    const eventId = idParam.parse(req.params.id);
    const { 'Idempotency-Key': key } = holdHeaders.parse({ 'Idempotency-Key': req.get('Idempotency-Key') });
    const { seatIds } = holdBody.parse(req.body);

    const trace: HoldTrace = { txAttempts: 0 };
    let status = 500;
    let outcome = 'ERROR';
    try {
      const booking = await holds.createHold({ userId: sessionUserId(res), eventId, seatIds, idempotencyKey: key }, trace);
      status = 201;
      outcome = trace.replayed ? 'REPLAYED' : 'HELD';
      res.status(201).json({
        bookingId: booking.bookingRef,
        expiresAt: booking.expiresAt,
        amountPaise: booking.amountPaise,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        status = err.status;
        outcome = err.code;
      }
      throw err;
    } finally {
      // One line per hold. It shows which requests reached MySQL, and what happened behind a 503.
      console.log(
        JSON.stringify({
          level: 'info',
          message: 'hold',
          request_id: res.locals.requestId,
          status,
          outcome,
          tx_attempts: trace.txAttempts,
          booking_ref: trace.bookingRef,
          cause: trace.cause,
        }),
      );
    }
  });

  return router;
}
