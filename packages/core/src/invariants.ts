import type { Pool, RowDataPacket } from './db.js';

export interface EventSeatCounts {
  eventId: number;
  inventory: number;
  /** Confirmed booking_seats rows. A double-booked seat counts twice. */
  confirmedRows: number;
  /** Distinct seats with at least one confirmed row. */
  distinctSeats: number;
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
  const [eventRows] = await pool.query<RowDataPacket[]>(
    `SELECT s.event_id, COUNT(DISTINCT s.id) AS inventory,
            COUNT(bs.seat_id) AS confirmed_rows, COUNT(DISTINCT bs.seat_id) AS distinct_seats
       FROM seats s
       LEFT JOIN booking_seats bs ON bs.seat_id = s.id AND bs.status = 'CONFIRMED'
      GROUP BY s.event_id ORDER BY s.event_id`,
  );

  // SUM() comes back as a string, because MySQL returns DECIMAL.
  const oversold = Number(oversoldRows[0]?.oversold ?? 0);
  const events = eventRows.map((r) => ({
    eventId: Number(r.event_id),
    inventory: Number(r.inventory),
    confirmedRows: Number(r.confirmed_rows),
    distinctSeats: Number(r.distinct_seats),
  }));

  const violations: string[] = [];
  if (oversold > 0) violations.push(`${oversold} active booking(s) on seats that were already taken`);
  for (const e of events) {
    if (e.confirmedRows > e.inventory) {
      violations.push(`event ${e.eventId}: ${e.confirmedRows} confirmed seats, but only ${e.inventory} exist`);
    }
  }
  return { oversold, events, violations };
}
