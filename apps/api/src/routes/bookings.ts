import { HttpError } from '@seatlock/core';
import type { Config, Pool, RowDataPacket } from '@seatlock/core';
import { Router } from 'express';
import { requireSession, sessionUserId } from '../middleware/auth.js';

export function bookingRoutes(config: Config, pool: Pool): Router {
  const router = Router();

  router.get('/bookings/:id', requireSession(config.SESSION_SECRET), async (req, res) => {
    // Someone else's booking gets the same 404 as an unknown one, so ids can't be probed.
    const [bookings] = await pool.query<RowDataPacket[]>(
      `SELECT id, public_id, event_id, status, amount_paise, expires_at
         FROM bookings WHERE public_id = ? AND user_id = ?`,
      [String(req.params.id), sessionUserId(res)],
    );
    const booking = bookings[0];
    if (!booking) throw new HttpError(404, 'BOOKING_NOT_FOUND', 'Booking not found');

    const [seats] = await pool.query<RowDataPacket[]>(
      `SELECT s.id, s.seat_no AS seatNo FROM booking_seats bs JOIN seats s ON s.id = bs.seat_id
        WHERE bs.booking_id = ? ORDER BY s.id`,
      [booking.id],
    );
    res.json({
      bookingId: booking.public_id,
      eventId: booking.event_id,
      status: booking.status,
      expiresAt: booking.expires_at,
      amountPaise: booking.amount_paise,
      seats,
    });
  });

  return router;
}
