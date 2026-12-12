import { BOOKING_COLUMNS, toBooking } from './bookings.js';
import type { Pool, RowDataPacket } from './db.js';
import { REDIS_GRACE_MS, restoreHold, saveHoldRequest } from './redis.js';
import type { Redis } from './redis.js';
import { withTransaction } from './transaction.js';

const BATCH = 500;

export interface RebuildReport {
  bookings: number;
  holdKeysAdded: number;
  holdKeysFixed: number;
  requestKeys: number;
}

/**
 * Restores one event's hold, userseats and holdreq keys from MySQL. Safe to run while the API is serving holds:
 * it never touches the key of a seat that is AVAILABLE in MySQL, because that may be a hold still in flight.
 */
export async function rebuildRedis(pool: Pool, redis: Redis, eventId: number): Promise<RebuildReport> {
  const report: RebuildReport = { bookings: 0, holdKeysAdded: 0, holdKeysFixed: 0, requestKeys: 0 };

  const [active] = await pool.query<RowDataPacket[]>(
    "SELECT id FROM bookings WHERE event_id = ? AND status = 'PENDING' AND expires_at > NOW(3) ORDER BY id",
    [eventId],
  );
  for (const { id } of active) {
    await withTransaction(pool, async (tx) => {
      // The lock keeps the booking from expiring, and its seat from going to someone else, until Redis is updated.
      const [rows] = await tx.query<RowDataPacket[]>(
        `SELECT public_id, user_id, TIMESTAMPDIFF(MICROSECOND, NOW(3), expires_at) DIV 1000 AS left_ms
           FROM bookings WHERE id = ? AND status = 'PENDING' AND expires_at > NOW(3) FOR UPDATE`,
        [id],
      );
      const booking = rows[0];
      if (!booking) return;
      const [seats] = await tx.query<RowDataPacket[]>('SELECT seat_id FROM booking_seats WHERE booking_id = ?', [id]);
      const claim = {
        bookingRef: booking.public_id,
        eventId,
        userId: Number(booking.user_id),
        seatIds: seats.map((s) => Number(s.seat_id)),
      };
      const { added, fixed } = await restoreHold(redis, claim, Number(booking.left_ms) + REDIS_GRACE_MS);
      report.bookings += 1;
      report.holdKeysAdded += added;
      report.holdKeysFixed += fixed;
    });
  }

  // Expired bookings too: a late retry must still get its original answer.
  for (let lastId = 0; ; ) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT ${BOOKING_COLUMNS} FROM bookings
        WHERE event_id = ? AND id > ? AND idempotency_key IS NOT NULL AND request_hash IS NOT NULL
          AND created_at > NOW(3) - INTERVAL 24 HOUR
        ORDER BY id LIMIT ?`,
      [eventId, lastId, BATCH],
    );
    for (const row of rows) {
      const booking = toBooking(row);
      await saveHoldRequest(
        redis,
        { ...booking, idempotencyKey: booking.idempotencyKey!, requestHash: booking.requestHash! },
        booking.replayMs,
      );
      lastId = booking.id;
    }
    report.requestKeys += rows.length;
    if (rows.length < BATCH) return report;
  }
}
