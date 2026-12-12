import { existsSync } from 'node:fs';
import { createPool } from '@seatlock/core';
import type { Pool } from '@seatlock/core';

if (existsSync('.env')) process.loadEnvFile('.env');

/** Integration tests wipe their database, so they only accept one whose name ends in _test. */
export function testDatabaseUrl(variable: 'TEST_DATABASE_URL' | 'NAIVE_TEST_DATABASE_URL'): string {
  const url = process.env[variable];
  if (!url) throw new Error(`${variable} is not set`);
  if (!new URL(url).pathname.endsWith('_test')) throw new Error(`${variable} must name a database ending in _test`);
  return url;
}

export const testPool = (variable: Parameters<typeof testDatabaseUrl>[0], size = 5): Pool =>
  createPool(testDatabaseUrl(variable), size);

/** Books seats directly in SQL, without any check, as a broken application would. */
export async function plantBooking(pool: Pool, userId: number, seatIds: number[], status: string): Promise<void> {
  const ref = `T${userId}-${seatIds.join('-')}`.padEnd(26, '0').slice(0, 26);
  await pool.query(
    'INSERT INTO bookings (public_id, user_id, event_id, status, amount_paise, expires_at) VALUES (?, ?, 1, ?, 100, NOW(3))',
    [ref, userId, status],
  );
  await pool.query(
    'INSERT INTO booking_seats (booking_id, seat_id, status) SELECT id, seat, ? FROM bookings JOIN JSON_TABLE(?, "$[*]" COLUMNS (seat BIGINT PATH "$")) j WHERE public_id = ?',
    [status, JSON.stringify(seatIds), ref],
  );
  if (status === 'EXPIRED') return;
  await pool.query('UPDATE seats SET status = ?, booking_id = (SELECT id FROM bookings WHERE public_id = ?) WHERE id IN (?)', [
    status === 'PENDING' ? 'HELD' : 'BOOKED',
    ref,
    seatIds,
  ]);
}
