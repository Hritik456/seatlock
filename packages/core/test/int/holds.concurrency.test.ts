import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HoldService,
  checkInvariants,
  clearEventKeys,
  expireDueBookings,
  holdKey,
  persistHold,
  redisReady,
  seedDatabase,
  userSeatsKey,
} from '@seatlock/core';
import type { RowDataPacket } from '@seatlock/core';
import { testPool } from '../../../../test/support/db.js';
import { countBookings, lapse, newHold, newKey, settle } from '../../../../test/support/holds.js';
import { testRedis } from '../../../../test/support/redis.js';

const pool = testPool('TEST_DATABASE_URL', 20);
const redis = testRedis();
let holds: HoldService;

const seed = () => seedDatabase(pool, { eventId: 1, seats: 20, users: 200, reset: true });
const expectClean = async () => expect(await checkInvariants(pool)).toMatchObject({ oversold: 0, violations: [] });

/** Every booking must own all the seats it asked for. */
async function expectNoPartialHolds(expectedSeats: number) {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT (SELECT COUNT(*) FROM seats WHERE booking_id = b.id) AS seats FROM bookings b',
  );
  expect(rows.map((r) => Number(r.seats))).toEqual(rows.map(() => expectedSeats));
}

beforeAll(() => redisReady(redis));
beforeEach(async () => {
  await seed();
  await clearEventKeys(redis, 1);
  holds = new HoldService({ pool, redis, holdTtlSeconds: 300 });
});
afterAll(async () => {
  redis.disconnect();
  await pool.end();
});

const users = Array.from({ length: 200 }, (_, i) => i + 1);

describe('holds under load', () => {
  it('200 parallel holds on 1 seat: exactly 1 succeeds, and only that one reaches MySQL', async () => {
    const traces = users.map(() => ({ txAttempts: 0 }));
    const { ok, errors } = await settle(
      users.map((userId, i) => holds.createHold({ userId, eventId: 1, seatIds: [1], idempotencyKey: newKey() }, traces[i])),
    );
    expect(ok).toHaveLength(1);
    expect(errors.every((e) => e.code === 'SEATS_UNAVAILABLE')).toBe(true);
    expect(traces.filter((t) => t.txAttempts > 0)).toHaveLength(1);
    expect(await redis.get(holdKey(1, 1))).toBe(ok[0]!.bookingRef);
    await expectClean();
  });

  it('without Redis, 200 parallel holds on 1 seat still give 1 booking', async () => {
    const { ok, errors } = await settle(users.map((userId) => persistHold(pool, newHold(userId, [1]))));
    expect(ok).toHaveLength(1);
    expect(errors.every((e) => e.code === 'SEATS_UNAVAILABLE')).toBe(true);
    expect(await countBookings(pool)).toBe(1);
    await expectClean();
  });

  it('the UNIQUE index alone rejects a double booking, even if seats.status is wrong', async () => {
    await persistHold(pool, newHold(1, [1]));
    await pool.query("UPDATE seats SET status = 'AVAILABLE', booking_id = NULL WHERE id = 1");
    await expect(persistHold(pool, newHold(2, [1]))).rejects.toMatchObject({
      status: 409,
      code: 'SEATS_UNAVAILABLE',
      extra: { conflicts: [1] },
    });
    expect((await checkInvariants(pool)).oversold).toBe(0);
    expect(await countBookings(pool)).toBe(1);
  });

  it('the conditional UPDATE alone rejects a taken seat, even without a booking_seats row', async () => {
    await pool.query("UPDATE seats SET status = 'BOOKED' WHERE id = 1");
    await expect(persistHold(pool, newHold(2, [1, 2]))).rejects.toMatchObject({ status: 409, extra: { conflicts: [1] } });
    expect(await countBookings(pool)).toBe(0);
  });

  it('overlapping multi-seat holds in different orders: all or nothing, with and without Redis', async () => {
    const orders = [[1, 2, 3], [3, 2, 1], [2, 3, 4], [4, 3, 2], [3, 4, 1], [1, 4, 3]];
    const seatsFor = (i: number) => orders[i % orders.length]!;
    const withRedis = await settle(
      users
        .slice(0, 60)
        .map((userId, i) => holds.createHold({ userId, eventId: 1, seatIds: seatsFor(i), idempotencyKey: newKey() })),
    );
    // Any two of these requests overlap, so only one can win.
    expect(withRedis.ok).toHaveLength(1);
    await expectNoPartialHolds(3);
    await expectClean();

    await seed();
    const withoutRedis = await settle(users.slice(0, 60).map((userId, i) => persistHold(pool, newHold(userId, seatsFor(i)))));
    expect(withoutRedis.ok).toHaveLength(1);
    expect(withoutRedis.errors.every((e) => e.status === 409)).toBe(true);
    await expectNoPartialHolds(3);
    await expectClean();
  });

  it('parallel holds that all expire the same stale bookings do not break each other', async () => {
    const a = await persistHold(pool, newHold(1, [1, 2]));
    const b = await persistHold(pool, newHold(2, [3, 4]));
    for (const { booking } of [a, b]) await lapse(pool, redis, booking.bookingRef);

    const requests = [[1, 3], [4, 2], [3, 1], [2, 4]];
    const { ok, errors } = await settle(
      users.slice(2, 42).map((userId, i) => persistHold(pool, newHold(userId, requests[i % 4]!))),
    );
    expect(ok).toHaveLength(2);
    expect(errors.every((e) => e.status === 409)).toBe(true);
    await expectClean();
  });

  it('one user, parallel holds on different seats: never over max_per_user, even without the userseats key', async () => {
    const request = (seatId: number) => ({ userId: 1, eventId: 1, seatIds: [seatId], idempotencyKey: newKey() });
    const first = await settle([1, 2, 3, 4, 5, 6, 7, 8].map((seatId) => holds.createHold(request(seatId))));
    expect(first.ok).toHaveLength(4);
    expect(first.errors.every((e) => e.code === 'LIMIT_REACHED')).toBe(true);

    await redis.del(userSeatsKey(1, 1));
    const second = await settle([11, 12, 13, 14].map((seatId) => holds.createHold(request(seatId))));
    expect(second.ok).toHaveLength(0);
    expect(second.errors.every((e) => e.code === 'LIMIT_REACHED')).toBe(true);
    expect(await redis.exists(holdKey(1, 11))).toBe(0);
    expect(await countBookings(pool)).toBe(4);
    await expectClean();
  });

  it('the same key sent 20 times in parallel makes one booking', async () => {
    const request = { userId: 1, eventId: 1, seatIds: [1, 2], idempotencyKey: newKey() };
    const { ok, errors } = await settle(Array.from({ length: 20 }, () => holds.createHold(request)));
    expect(errors.every((e) => e.code === 'IN_PROGRESS' && e.retryAfter === 1)).toBe(true);
    expect(new Set(ok.map((b) => b.bookingRef)).size).toBe(1);
    expect(await countBookings(pool)).toBe(1);

    await seed();
    const direct = await settle(
      Array.from({ length: 20 }, () => persistHold(pool, newHold(1, [1, 2], { idempotencyKey: request.idempotencyKey }))),
    );
    expect(direct.ok).toHaveLength(20);
    expect(direct.ok.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await countBookings(pool)).toBe(1);
  });

  it('several expiry sweeps at once expire each booking exactly once', async () => {
    for (let i = 1; i <= 20; i++) await persistHold(pool, newHold(i, [i]));
    await pool.query('UPDATE bookings SET expires_at = NOW(3) - INTERVAL 1 SECOND');
    const counts = await Promise.all(Array.from({ length: 5 }, () => expireDueBookings(pool, redis, 3)));
    expect(counts.reduce((a, b) => a + b)).toBe(20);
    const [seats] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM seats WHERE status = 'AVAILABLE'");
    expect(seats[0]!.n).toBe(20);
    await expectClean();
  });
});
