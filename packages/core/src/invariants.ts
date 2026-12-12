import type { Pool, RowDataPacket } from './db.js';

export interface EventSeatCounts {
  eventId: number;
  inventory: number;
  /** Confirmed booking_seats rows. A double-booked seat counts twice. */
  confirmedRows: number;
  /** Distinct seats with at least one confirmed row. */
  distinctSeats: number;
  /** PENDING booking_seats rows: seats held but not paid for. */
  pendingRows: number;
  /** Seats whose own status is HELD. */
  heldSeats: number;
}

export interface InvariantReport {
  /** Active booking_seats rows beyond the first one, summed over all seats. */
  oversold: number;
  events: EventSeatCounts[];
  violations: string[];
}

export async function checkInvariants(pool: Pool): Promise<InvariantReport> {
  const [oversoldRows] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(n - 1), 0) AS oversold
       FROM (SELECT COUNT(*) AS n FROM booking_seats
              WHERE active_seat_id IS NOT NULL GROUP BY active_seat_id) per_seat`,
  );
  // Every seat must agree with its active booking. `booking_id` names the last writer, so a double booking in the
  // naive database is counted as oversold above, and not again here.
  const [mismatchRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n
       FROM seats s
       LEFT JOIN booking_seats bs ON bs.booking_id = s.booking_id AND bs.seat_id = s.id
        AND bs.status = CASE s.status WHEN 'HELD' THEN 'PENDING' WHEN 'BOOKED' THEN 'CONFIRMED' END
      WHERE IF(s.status = 'AVAILABLE',
               s.booking_id IS NOT NULL OR EXISTS (SELECT 1 FROM booking_seats a WHERE a.seat_id = s.id AND a.active_seat_id IS NOT NULL),
               bs.seat_id IS NULL)`,
  );
  const [overLimitRows] = await pool.query<RowDataPacket[]>(
    `SELECT b.event_id, b.user_id, COUNT(*) AS active, e.max_per_user
       FROM booking_seats bs
       JOIN bookings b ON b.id = bs.booking_id
       JOIN events e ON e.id = b.event_id
      WHERE bs.active_seat_id IS NOT NULL
      GROUP BY b.event_id, b.user_id, e.max_per_user HAVING active > e.max_per_user`,
  );
  const [eventRows] = await pool.query<RowDataPacket[]>(
    `SELECT s.event_id, COUNT(DISTINCT s.id) AS inventory,
            COUNT(DISTINCT IF(s.status = 'HELD', s.id, NULL)) AS held_seats,
            COALESCE(SUM(bs.status = 'PENDING'), 0) AS pending_rows,
            COALESCE(SUM(bs.status = 'CONFIRMED'), 0) AS confirmed_rows,
            COUNT(DISTINCT IF(bs.status = 'CONFIRMED', s.id, NULL)) AS distinct_seats
       FROM seats s
       LEFT JOIN booking_seats bs ON bs.seat_id = s.id AND bs.status IN ('PENDING', 'CONFIRMED')
      GROUP BY s.event_id ORDER BY s.event_id`,
  );

  // SUM() comes back as a string, because MySQL returns DECIMAL.
  const oversold = Number(oversoldRows[0]?.oversold ?? 0);
  const events = eventRows.map((r) => ({
    eventId: Number(r.event_id),
    inventory: Number(r.inventory),
    confirmedRows: Number(r.confirmed_rows),
    distinctSeats: Number(r.distinct_seats),
    pendingRows: Number(r.pending_rows),
    heldSeats: Number(r.held_seats),
  }));

  const violations: string[] = [];
  if (oversold > 0) violations.push(`${oversold} active booking(s) on seats that were already taken`);
  for (const e of events) {
    if (e.confirmedRows > e.inventory) {
      violations.push(`event ${e.eventId}: ${e.confirmedRows} confirmed seats, but only ${e.inventory} exist`);
    }
  }
  const mismatched = Number(mismatchRows[0]?.n ?? 0);
  if (mismatched > 0) violations.push(`${mismatched} seat(s) whose status does not match their booking`);
  for (const r of overLimitRows) {
    violations.push(`event ${r.event_id}: user ${r.user_id} has ${r.active} active seats, but the limit is ${r.max_per_user}`);
  }
  return { oversold, events, violations };
}
