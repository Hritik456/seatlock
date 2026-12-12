import type { RowDataPacket } from './db.js';

/** The parts of a booking that the hold response and the Redis keys need. */
export interface BookingRecord {
  id: number;
  bookingRef: string;
  userId: number;
  eventId: number;
  amountPaise: number;
  expiresAt: Date;
  /** Null for bookings that were not created by POST /holds. */
  idempotencyKey: string | null;
  requestHash: string | null;
  /** How long a retry with the same key must still get this booking from Redis: 24 h from its creation. */
  replayMs: number;
}

export const BOOKING_COLUMNS = `id, public_id, user_id, event_id, amount_paise, expires_at, idempotency_key, request_hash,
  TIMESTAMPDIFF(MICROSECOND, NOW(3), created_at + INTERVAL 24 HOUR) DIV 1000 AS replay_ms`;

export const toBooking = (row: RowDataPacket): BookingRecord => ({
  id: Number(row.id),
  bookingRef: row.public_id,
  userId: Number(row.user_id),
  eventId: Number(row.event_id),
  amountPaise: Number(row.amount_paise),
  expiresAt: row.expires_at,
  idempotencyKey: row.idempotency_key,
  requestHash: row.request_hash,
  replayMs: Number(row.replay_ms),
});
