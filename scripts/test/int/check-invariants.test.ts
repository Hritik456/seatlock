import { spawnSync } from 'node:child_process';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase } from '@seatlock/core';
import { plantBooking, testDatabaseUrl, testPool } from '../../../test/support/db.js';

const url = testDatabaseUrl('NAIVE_TEST_DATABASE_URL');
const pool = testPool('NAIVE_TEST_DATABASE_URL');

function run(databaseUrl: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', '--conditions=source', 'scripts/check-invariants.ts', '--db', 'naive', ...args],
    { env: { ...process.env, NAIVE_DATABASE_URL: databaseUrl }, encoding: 'utf8' },
  );
}

describe('check-invariants exit codes', () => {
  beforeEach(() => seedDatabase(pool, { eventId: 1, seats: 3, users: 3, reset: true }));
  afterAll(() => pool.end());

  it('0 when clean, 1 on a violation', async () => {
    await plantBooking(pool, 1, [1], 'CONFIRMED');
    expect(run(url).status).toBe(0);

    await plantBooking(pool, 2, [1], 'CONFIRMED');
    const violated = run(url);
    expect(violated.status).toBe(1);
    expect(violated.stdout).toContain('oversold: 1');
  });

  it('2 when the check itself fails', () => {
    expect(run('mysql://nobody:x@127.0.0.1:1/none').status).toBe(2); // no connection
    expect(run(url, '--nope').status).toBe(2); // bad option
  });

  it('2 when there is nothing to check', async () => {
    await pool.query('DELETE FROM seats');
    expect(run(url).status).toBe(2);
  });
});
