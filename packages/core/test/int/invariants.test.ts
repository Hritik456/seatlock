import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { checkInvariants, seedDatabase } from '@seatlock/core';
import { plantBooking, testPool } from '../../../../test/support/db.js';

// The naive test database stays on V1. From V2 on, MySQL itself would reject the planted double booking.
const pool = testPool('NAIVE_TEST_DATABASE_URL');

describe('checkInvariants', () => {
  beforeEach(() => seedDatabase(pool, { eventId: 1, seats: 3, users: 5, reset: true }));
  afterAll(() => pool.end());

  it('reports nothing when each seat is booked once', async () => {
    await plantBooking(pool, 1, [1, 2], 'CONFIRMED');
    await plantBooking(pool, 2, [3], 'CONFIRMED');
    expect(await checkInvariants(pool)).toEqual({
      oversold: 0,
      events: [{ eventId: 1, inventory: 3, confirmedRows: 3, distinctSeats: 3, pendingRows: 0, heldSeats: 0 }],
      violations: [],
    });
  });

  it('finds a planted double booking', async () => {
    await plantBooking(pool, 1, [1], 'CONFIRMED');
    await plantBooking(pool, 2, [1], 'CONFIRMED');
    const report = await checkInvariants(pool);
    expect(report).toMatchObject({ oversold: 1, events: [{ confirmedRows: 2, distinctSeats: 1 }] });
    expect(report.violations).toHaveLength(1);
  });

  it('counts every extra booking, and reports confirmed seats above inventory', async () => {
    for (const userId of [1, 2, 3, 4]) await plantBooking(pool, userId, [1], 'CONFIRMED');
    const report = await checkInvariants(pool);
    expect(report.oversold).toBe(3);
    expect(report.violations).toHaveLength(2);
  });

  it('counts PENDING as active but ignores EXPIRED', async () => {
    await plantBooking(pool, 1, [1, 2], 'CONFIRMED');
    await plantBooking(pool, 2, [1], 'PENDING');
    await plantBooking(pool, 3, [2], 'EXPIRED');
    expect((await checkInvariants(pool)).oversold).toBe(1);
  });

  it('finds seats whose status does not match their booking', async () => {
    await plantBooking(pool, 1, [1], 'PENDING');
    await plantBooking(pool, 2, [2], 'CONFIRMED');
    expect(await checkInvariants(pool)).toMatchObject({ violations: [], events: [{ pendingRows: 1, heldSeats: 1 }] });

    await pool.query("UPDATE seats SET status = 'AVAILABLE', booking_id = NULL WHERE id = 1"); // still has an active booking
    await pool.query("UPDATE seats SET status = 'HELD' WHERE id = 2"); // the booking is CONFIRMED
    await pool.query("UPDATE seats SET status = 'BOOKED' WHERE id = 3"); // has no booking at all
    expect((await checkInvariants(pool)).violations).toEqual(['3 seat(s) whose status does not match their booking']);
  });

  it('finds a user with more seats than the event allows', async () => {
    await pool.query('UPDATE events SET max_per_user = 2');
    await plantBooking(pool, 1, [1, 2], 'CONFIRMED');
    expect((await checkInvariants(pool)).violations).toEqual([]);
    await plantBooking(pool, 1, [3], 'PENDING');
    expect((await checkInvariants(pool)).violations).toEqual(['event 1: user 1 has 3 active seats, but the limit is 2']);
  });
});
