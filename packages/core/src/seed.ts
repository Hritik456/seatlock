import type { Pool, PoolConnection, RowDataPacket } from './db.js';

export interface SeedOptions {
  eventId: number;
  seats: number;
  users: number;
  /** Deletes everything in the database first. */
  reset: boolean;
}

const SEATS_PER_ROW = 40;
const BATCH = 1000;
const TABLES = ['booking_seats', 'seats', 'bookings', 'events', 'users'];

/** 0 -> A, 25 -> Z, 26 -> AA */
export function rowLabel(index: number): string {
  const letter = String.fromCharCode(65 + (index % 26));
  return index < 26 ? letter : rowLabel(Math.floor(index / 26) - 1) + letter;
}

/** Seat ids are 1..N in every database, so the main and naive databases always agree. */
export function buildSeats(count: number): { id: number; seatNo: string; pricePaise: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const position = i / count;
    return {
      id: i + 1,
      seatNo: `${rowLabel(Math.floor(i / SEATS_PER_ROW))}${(i % SEATS_PER_ROW) + 1}`,
      pricePaise: position < 0.2 ? 250_000 : position < 0.6 ? 150_000 : 80_000,
    };
  });
}

async function insertRows(conn: PoolConnection, sql: string, rows: unknown[][]): Promise<void> {
  for (let i = 0; i < rows.length; i += BATCH) await conn.query(sql, [rows.slice(i, i + BATCH)]);
}

async function wipe(conn: PoolConnection): Promise<void> {
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    for (const table of TABLES) await conn.query(`TRUNCATE TABLE ${table}`);
  } finally {
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  }
}

/** Creates one event with its seats, and users 1..N. */
export async function seedDatabase(pool: Pool, options: SeedOptions): Promise<void> {
  const conn = await pool.getConnection();
  try {
    if (options.reset) {
      await wipe(conn);
    } else {
      const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT EXISTS (SELECT 1 FROM users) OR EXISTS (SELECT 1 FROM events) AS has_data',
      );
      if (rows[0]?.has_data) throw new Error('The database already has data. Pass --reset to wipe it first.');
    }

    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO events (id, name, starts_at, sale_opens_at)
       VALUES (?, 'SeatLock Live', NOW(3) + INTERVAL 30 DAY, NOW(3) - INTERVAL 1 HOUR)`,
      [options.eventId],
    );
    await insertRows(
      conn,
      'INSERT INTO seats (id, event_id, seat_no, price_paise) VALUES ?',
      buildSeats(options.seats).map((s) => [s.id, options.eventId, s.seatNo, s.pricePaise]),
    );
    await insertRows(
      conn,
      'INSERT INTO users (id, name) VALUES ?',
      Array.from({ length: options.users }, (_, i) => [i + 1, `Test user ${i + 1}`]),
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}
