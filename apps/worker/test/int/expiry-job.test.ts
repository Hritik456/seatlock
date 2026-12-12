import { clearEventKeys, holdKey, persistHold, redisReady, seedDatabase } from '@seatlock/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testPool } from '../../../../test/support/db.js';
import { newHold, seatStatus, statusOf } from '../../../../test/support/holds.js';
import { testRedis, testRedisUrl } from '../../../../test/support/redis.js';
import { SCHEDULER_ID, startExpiryJob } from '../../src/expiry-job.js';
import type { ExpiryJob } from '../../src/expiry-job.js';

const pool = testPool('TEST_DATABASE_URL');
const redis = testRedis();
const jobs: ExpiryJob[] = [];

async function startJob(everyMs: number, repairMs: number): Promise<ExpiryJob> {
  const job = await startExpiryJob({ pool, redis, redisUrl: testRedisUrl(), everyMs, repairMs });
  jobs.push(job);
  return job;
}

/** Creates a hold that has already expired, then waits until the job has swept it from MySQL and Redis. */
async function expectSweep(userId: number, seatId: number): Promise<void> {
  const { booking } = await persistHold(pool, newHold(userId, [seatId]));
  await redis.set(holdKey(1, seatId), booking.bookingRef);
  await pool.query('UPDATE bookings SET expires_at = NOW(3) - INTERVAL 1 SECOND WHERE id = ?', [booking.id]);
  await vi.waitFor(
    async () => {
      expect(await statusOf(pool, booking.bookingRef)).toBe('EXPIRED');
      expect(await seatStatus(pool, seatId)).toBe('AVAILABLE');
      expect(await redis.exists(holdKey(1, seatId))).toBe(0);
    },
    { timeout: 8000, interval: 100 },
  );
}

beforeAll(() => redisReady(redis));
beforeEach(async () => {
  await seedDatabase(pool, { eventId: 1, seats: 5, users: 5, reset: true });
  await clearEventKeys(redis, 1);
});
afterEach(async () => {
  const running = jobs.splice(0);
  await running[0]?.queue.obliterate({ force: true });
  for (const job of running) await job.close();
});
afterAll(async () => {
  redis.disconnect();
  await pool.end();
});

describe('expiry job', () => {
  it('sweeps expired holds, also with two workers', async () => {
    await startJob(500, 60_000);
    await startJob(500, 60_000);
    await expectSweep(1, 1);
    await expectSweep(2, 2);
  });

  it('still fires when the schedule is written again more often than it fires', async () => {
    await startJob(1000, 200);
    await expectSweep(1, 1);
    await expectSweep(2, 2);
  });

  it('comes back after Redis lost the schedule', async () => {
    const job = await startJob(500, 1500);
    await expectSweep(1, 1);

    await job.queue.removeJobScheduler(SCHEDULER_ID);
    expect(await job.queue.getJobSchedulersCount()).toBe(0);
    await expectSweep(2, 2);
    expect(await job.queue.getJobSchedulersCount()).toBe(1);
  });
});
