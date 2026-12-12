/**
 * DEMO OF WHAT NOT TO DO. This endpoint oversells on purpose.
 *
 * It reads the seat status, then writes, with nothing to stop another request doing the same in between.
 * It exists only when ENABLE_NAIVE=1, uses only the seatlock_naive database, and is refused in production.
 * See docs/adr/0001-naive-demo-isolated-database.md.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError, ulid } from '@seatlock/core';
import type { Config, Pool, ResultSetHeader, RowDataPacket } from '@seatlock/core';
import { Router } from 'express';
import { z } from 'zod';
import { requireSession, sessionUserId } from '../middleware/auth.js';
import { idParam } from '../params.js';

const bookBody = z.object({
  seatIds: z
    .array(z.number().int().positive())
    .min(1)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, 'must be distinct'),
});

export function naiveRoutes(config: Config, pool: Pool): Router {
  const router = Router();

  router.post('/naive/events/:id/book', requireSession(config.SESSION_SECRET), async (req, res) => {
    const eventId = idParam.parse(req.params.id);
    const { seatIds } = bookBody.parse(req.body);

    // 1. Read.
    const [seats] = await pool.query<RowDataPacket[]>(
      'SELECT id, price_paise, status FROM seats WHERE event_id = ? AND id IN (?)',
      [eventId, seatIds],
    );
    if (seats.length !== seatIds.length) {
      throw new HttpError(400, 'SEAT_NOT_IN_EVENT', 'Every seat must belong to this event');
    }
    const conflicts = seats.filter((s) => s.status !== 'AVAILABLE').map((s) => Number(s.id));
    if (conflicts.length > 0) {
      throw new HttpError(409, 'SEATS_UNAVAILABLE', 'Some seats are already taken', { conflicts });
    }

    // 2. The race window. Every other request that read AVAILABLE is now on its way to booking the same seat.
    if (config.NAIVE_DELAY_MS > 0) await sleep(config.NAIVE_DELAY_MS);

    // 3. Write, without checking again. Separate autocommit statements on purpose: the ADR explains why.
    const bookingRef = ulid();
    const amountPaise = seats.reduce((sum, s) => sum + Number(s.price_paise), 0);
    const bookingId = await insertBooking(pool, bookingRef, sessionUserId(res), eventId, amountPaise);
    await pool.query('INSERT INTO booking_seats (booking_id, seat_id, status) VALUES ?', [
      seatIds.map((seatId) => [bookingId, seatId, 'CONFIRMED']),
    ]);
    await pool.query("UPDATE seats SET status = 'BOOKED', booking_id = ? WHERE id IN (?)", [bookingId, seatIds]);

    res.status(201).json({ bookingId: bookingRef, amountPaise });
  });

  return router;
}

async function insertBooking(pool: Pool, ref: string, userId: number, eventId: number, amount: number): Promise<number> {
  try {
    const [result] = await pool.execute<ResultSetHeader>(
      `INSERT INTO bookings (public_id, user_id, event_id, status, amount_paise, expires_at)
       VALUES (?, ?, ?, 'CONFIRMED', ?, NOW(3))`,
      [ref, userId, eventId, amount],
    );
    return result.insertId;
  } catch (err) {
    // Guests from /auth/guest exist only in the main database, not in this one.
    if ((err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2') {
      throw new HttpError(400, 'USER_NOT_SEEDED', 'The naive demo only accepts users created by the seed script');
    }
    throw err;
  }
}
