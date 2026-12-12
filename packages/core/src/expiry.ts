import { BOOKING_COLUMNS, toBooking } from './bookings.js';
import type { BookingRecord } from './bookings.js';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from './db.js';
import { releaseSeats, saveHoldRequest } from './redis.js';
import type { Redis } from './redis.js';
import { withTransaction } from './transaction.js';

export interface ExpiredBooking extends BookingRecord {
  seatIds: number[];
}

/**
 * PENDING → EXPIRED, and its seats become AVAILABLE. Used by the hold path and by the expiry job.
 * Returns null if the booking is no longer PENDING or has not expired: someone else was faster.
 * After COMMIT, the caller must pass the result to releaseExpired().
 */
export async function expireBooking(tx: PoolConnection, bookingId: number): Promise<ExpiredBooking | null> {
  const [booking] = await tx.query<ResultSetHeader>(
    "UPDATE bookings SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING' AND expires_at <= NOW(3)",
    [bookingId],
  );
  if (booking.affectedRows === 0) return null;

  const [bookingSeats] = await tx.query<ResultSetHeader>(
    "UPDATE booking_seats SET status = 'EXPIRED' WHERE booking_id = ? AND status = 'PENDING'",
    [bookingId],
  );
  const [seats] = await tx.query<ResultSetHeader>(
    "UPDATE seats SET status = 'AVAILABLE', booking_id = NULL, held_until = NULL WHERE booking_id = ? AND status = 'HELD'",
    [bookingId],
  );
  if (seats.affectedRows !== bookingSeats.affectedRows) {
    // Don't throw: the job would fail on this booking every time and never reach the others.
    // check-invariants reports the same mismatch.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'expired booking did not match its seats',
        booking_id: bookingId,
        booking_seats: bookingSeats.affectedRows,
        seats: seats.affectedRows,
      }),
    );
  }

  const [rows] = await tx.query<RowDataPacket[]>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = ?`, [bookingId]);
  const [seatRows] = await tx.query<RowDataPacket[]>('SELECT seat_id FROM booking_seats WHERE booking_id = ?', [bookingId]);
  return { ...toBooking(rows[0]!), seatIds: seatRows.map((r) => Number(r.seat_id)) };
}

/** Frees the Redis keys of expired bookings. Never throws: if Redis fails here, the keys' TTL frees them. */
export async function releaseExpired(redis: Redis, expired: ExpiredBooking[]): Promise<void> {
  const results = await Promise.allSettled(
    expired.flatMap((b) => {
      const { idempotencyKey, requestHash } = b;
      return [
        releaseSeats(redis, b),
        // Normally already there. It is missing if the API crashed right after COMMIT.
        idempotencyKey && requestHash ? saveHoldRequest(redis, { ...b, idempotencyKey, requestHash }, b.replayMs) : undefined,
      ];
    }),
  );
  const failed = results.filter((r) => r.status === 'rejected').length;
  if (failed > 0) console.error(JSON.stringify({ level: 'error', message: 'could not release expired holds in redis', failed }));
}

/**
 * Expires every booking that is due, in small batches. Safe to run on many workers at once:
 * SKIP LOCKED makes each of them take different bookings.
 */
export async function expireDueBookings(pool: Pool, redis: Redis, batchSize = 20): Promise<number> {
  let total = 0;
  for (;;) {
    const { found, expired } = await withTransaction(pool, async (tx) => {
      // In index order, so that only the rows of this batch get locked. The order can't cause a deadlock,
      // because SKIP LOCKED never waits for a booking.
      const [due] = await tx.query<RowDataPacket[]>(
        `SELECT id FROM bookings WHERE status = 'PENDING' AND expires_at <= NOW(3)
          ORDER BY expires_at LIMIT ? FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      const done: ExpiredBooking[] = [];
      for (const row of due) {
        const booking = await expireBooking(tx, Number(row.id));
        if (booking) done.push(booking);
      }
      return { found: due.length, expired: done };
    });
    await releaseExpired(redis, expired);
    total += expired.length;
    if (found < batchSize) return total;
  }
}
