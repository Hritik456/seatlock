import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase, withTransaction } from '@seatlock/core';
import type { RowDataPacket } from '@seatlock/core';
import { testPool } from '../../../../test/support/db.js';
import { mysqlError } from '../../../../test/support/holds.js';

const pool = testPool('TEST_DATABASE_URL');
const PRICE = 'SELECT price_paise AS p FROM seats WHERE id = 1';

describe('withTransaction', () => {
  beforeEach(() => seedDatabase(pool, { eventId: 1, seats: 3, users: 1, reset: true }));
  afterAll(() => pool.end());

  it('runs at READ COMMITTED, although the server default is REPEATABLE READ', async () => {
    const [defaults] = await pool.query<RowDataPacket[]>('SELECT @@GLOBAL.transaction_isolation AS level');
    expect(defaults[0]!.level).toBe('REPEATABLE-READ');

    const seen = await withTransaction(pool, async (tx) => {
      await tx.query(PRICE);
      await pool.query('UPDATE seats SET price_paise = 12345 WHERE id = 1'); // another connection commits
      const [rows] = await tx.query<RowDataPacket[]>(PRICE);
      return rows[0]!.p;
    });
    expect(seen).toBe(12345);
  });

  it('waits for a lock for 3 s at most', async () => {
    const seconds = await withTransaction(pool, async (tx) => {
      const [rows] = await tx.query<RowDataPacket[]>('SELECT @@SESSION.innodb_lock_wait_timeout AS s');
      return rows[0]!.s;
    });
    expect(seconds).toBe(3);
  });

  it('rolls back before it retries a lock timeout, so the first attempt leaves nothing behind', async () => {
    let attempts = 0;
    await withTransaction(pool, async (tx) => {
      attempts += 1;
      await tx.query('UPDATE seats SET price_paise = price_paise + 1 WHERE id = 1');
      if (attempts === 1) throw mysqlError('ER_LOCK_WAIT_TIMEOUT');
    });
    expect(attempts).toBe(2);
    const [rows] = await pool.query<RowDataPacket[]>(PRICE);
    expect(rows[0]!.p).toBe(250_001);
  });

  it('gives up after 3 retries', async () => {
    let attempts = 0;
    const alwaysDeadlocks = () => {
      attempts += 1;
      throw mysqlError('ER_LOCK_DEADLOCK');
    };
    await expect(withTransaction(pool, alwaysDeadlocks)).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' });
    expect(attempts).toBe(4);
  });
});
