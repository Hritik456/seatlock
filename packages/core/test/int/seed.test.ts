import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase } from '@seatlock/core';
import type { Pool, RowDataPacket } from '@seatlock/core';
import { testPool } from '../../../../test/support/db.js';

const main = testPool('TEST_DATABASE_URL');
const naive = testPool('NAIVE_TEST_DATABASE_URL');
const options = { eventId: 1, seats: 50, users: 20, reset: true };

const rowsOf = async (pool: Pool, sql: string) => (await pool.query<RowDataPacket[]>(sql))[0];

describe('seedDatabase', () => {
  beforeEach(() => seedDatabase(main, options));
  afterAll(() => Promise.all([main.end(), naive.end()]));

  it('creates one event, its seats and the users', async () => {
    expect(await rowsOf(main, 'SELECT id, max_per_user FROM events')).toEqual([{ id: 1, max_per_user: 4 }]);
    expect(await rowsOf(main, "SELECT COUNT(*) AS n FROM seats WHERE event_id = 1 AND status = 'AVAILABLE'")).toEqual([{ n: 50 }]);
    expect(await rowsOf(main, 'SELECT COUNT(*) AS n, MIN(id) AS lo, MAX(id) AS hi FROM users')).toEqual([{ n: 20, lo: 1, hi: 20 }]);
  });

  it('gives both databases the same seat ids, seat numbers and user ids', async () => {
    await seedDatabase(naive, options);
    for (const sql of ['SELECT id, seat_no, price_paise FROM seats ORDER BY id', 'SELECT id FROM users ORDER BY id']) {
      expect(await rowsOf(naive, sql)).toEqual(await rowsOf(main, sql));
    }
  });

  it('refuses a database that already has data, unless reset is set', async () => {
    await expect(seedDatabase(main, { ...options, reset: false })).rejects.toThrow(/--reset/);
    await seedDatabase(main, { ...options, seats: 10 });
    expect(await rowsOf(main, 'SELECT COUNT(*) AS n FROM seats')).toEqual([{ n: 10 }]);
  });
});
