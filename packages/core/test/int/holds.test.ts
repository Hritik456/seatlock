import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HoldService,
  checkInvariants,
  clearEventKeys,
  createRedis,
  expireDueBookings,
  holdKey,
  holdRequestKey,
  persistHold,
  rebuildRedis,
  redisReady,
  seedDatabase,
  userSeatsKey,
} from '@seatlock/core';
import type { RowDataPacket } from '@seatlock/core';
import { testPool } from '../../../../test/support/db.js';
import { countBookings, hookedPool, lapse, mysqlError, newHold, newKey, seatStatus, statusOf } from '../../../../test/support/holds.js';
import type { PoolHooks } from '../../../../test/support/holds.js';
import { testRedis } from '../../../../test/support/redis.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const pool = testPool('TEST_DATABASE_URL');
const redis = testRedis();

const service = (hooks: PoolHooks = {}, holdTtlSeconds = 300) =>
  new HoldService({ pool: hookedPool(pool, hooks), redis, holdTtlSeconds });
const request = (userId: number, seatIds: number[], idempotencyKey = newKey()) => ({ userId, eventId: 1, seatIds, idempotencyKey });
const eventKeys = async () => (await redis.keys('*{event:1}*')).sort();
const expectClean = async () => expect((await checkInvariants(pool)).violations).toEqual([]);

beforeAll(() => redisReady(redis));
beforeEach(async () => {
  await seedDatabase(pool, { eventId: 1, seats: 12, users: 5, reset: true });
  await clearEventKeys(redis, 1);
});
afterAll(async () => {
  redis.disconnect();
  await pool.end();
});

describe('a successful hold', () => {
  it('writes the booking to MySQL and all the keys to Redis', async () => {
    const req = request(1, [2, 1]);
    const booking = await service().createHold(req);
    expect(booking.amountPaise).toBe(500_000);
    expect(await statusOf(pool, booking.bookingRef)).toBe('PENDING');
    expect(await seatStatus(pool, 1)).toBe('HELD');
    expect(await redis.mget(holdKey(1, 1), holdKey(1, 2))).toEqual([booking.bookingRef, booking.bookingRef]);
    expect(await redis.zrange(userSeatsKey(1, 1), 0, -1)).toEqual(['1', '2']);

    // holdreq outlives the hold. The seat keys outlive the MySQL hold only by the grace period.
    expect(await redis.pttl(holdRequestKey(1, 1, req.idempotencyKey))).toBeGreaterThan(DAY_MS - 60_000);
    const redisLeft = await redis.pttl(holdKey(1, 1));
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT TIMESTAMPDIFF(MICROSECOND, NOW(3), expires_at) / 1000 AS ms FROM bookings',
    );
    expect(redisLeft).toBeGreaterThan(Number(rows[0]!.ms));
    expect(redisLeft).toBeLessThanOrEqual(305_000);
    await expectClean();
  });

  it('keeps holdreq short until the booking is committed', async () => {
    const req = request(1, [1]);
    let ttlInFlight = 0;
    const commit: PoolHooks['commit'] = async (conn) => {
      ttlInFlight = await redis.pttl(holdRequestKey(1, 1, req.idempotencyKey));
      await conn.commit();
    };
    await service({ commit }).createHold(req);
    expect(ttlInFlight).toBeGreaterThan(0);
    expect(ttlInFlight).toBeLessThanOrEqual(305_000);
  });
});

describe('a seat that is taken', () => {
  it('lists the conflicting seats, and writes nothing', async () => {
    await service().createHold(request(1, [1, 2]));
    const before = await eventKeys();
    await expect(service().createHold(request(2, [2, 3]))).rejects.toMatchObject({
      status: 409,
      code: 'SEATS_UNAVAILABLE',
      extra: { conflicts: [2] },
    });
    expect(await eventKeys()).toEqual(before);
  });

  it('releases my keys when only MySQL knows about the conflict', async () => {
    const other = await persistHold(pool, newHold(1, [1]));
    await expect(service().createHold(request(2, [1, 3]))).rejects.toMatchObject({ status: 409, extra: { conflicts: [1] } });
    expect(await eventKeys()).toEqual([]);
    expect(await seatStatus(pool, 3)).toBe('AVAILABLE');
    expect(await statusOf(pool, other.booking.bookingRef)).toBe('PENDING');
  });
});

describe('expiry', () => {
  it('frees the seat in MySQL and Redis after a short hold lapses', async () => {
    const booking = await service({}, 2).createHold(request(1, [1, 2]));
    expect(await expireDueBookings(pool, redis)).toBe(0);
    await sleep(2100);
    expect(await expireDueBookings(pool, redis)).toBe(1);
    expect(await statusOf(pool, booking.bookingRef)).toBe('EXPIRED');
    expect(await seatStatus(pool, 1)).toBe('AVAILABLE');
    expect(await redis.exists(holdKey(1, 1), holdKey(1, 2), userSeatsKey(1, 1))).toBe(0);
    await service().createHold(request(2, [1, 2]));
    await expectClean();
  });

  it('a new user can take a seat whose booking expired but was never swept', async () => {
    const old = await service().createHold(request(1, [1, 2]));
    await lapse(pool, redis, old.bookingRef);
    const fresh = await service().createHold(request(2, [1]));
    expect(await statusOf(pool, old.bookingRef)).toBe('EXPIRED');
    expect(await seatStatus(pool, 2)).toBe('AVAILABLE');
    expect(await redis.get(holdKey(1, 1))).toBe(fresh.bookingRef);
    await expectClean();
  });

  it("expires the user's own stale hold on other seats, so they never own more than the limit", async () => {
    const old = await service().createHold(request(1, [1, 2, 3, 4]));
    await lapse(pool, redis, old.bookingRef);
    await service().createHold(request(1, [5, 6, 7, 8]));
    expect(await statusOf(pool, old.bookingRef)).toBe('EXPIRED');
    expect(await seatStatus(pool, 1)).toBe('AVAILABLE');
    await expectClean();
  });

  it("does not touch another hold's key, and writes a missing holdreq again", async () => {
    const req = request(1, [1]);
    const old = await service().createHold(req);
    await lapse(pool, redis, old.bookingRef);
    await redis.del(holdRequestKey(1, 1, req.idempotencyKey)); // as if the API had crashed right after COMMIT
    await redis.set(holdKey(1, 1), 'someone-else');
    expect(await expireDueBookings(pool, redis)).toBe(1);
    expect(await redis.get(holdKey(1, 1))).toBe('someone-else');
    expect(await redis.pttl(holdRequestKey(1, 1, req.idempotencyKey))).toBeGreaterThan(DAY_MS - 60_000);
  });
});

describe('retries with the same Idempotency-Key', () => {
  it('return the same booking, and refuse a different request', async () => {
    const req = request(1, [1, 2]);
    const { bookingRef, expiresAt, amountPaise } = await service().createHold(req);
    const retry = await service().createHold({ ...req, seatIds: [2, 1] });
    expect(retry).toMatchObject({ bookingRef, expiresAt, amountPaise });
    await expect(service().createHold({ ...req, seatIds: [3] })).rejects.toMatchObject({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await countBookings(pool)).toBe(1);
  });

  it('find the booking in MySQL if Redis lost the key, even when the limit is used up', async () => {
    const req = request(1, [1, 2, 3]);
    const first = await service().createHold(req);
    await clearEventKeys(redis, 1);
    expect((await service().createHold(req)).bookingRef).toBe(first.bookingRef);
    await clearEventKeys(redis, 1);
    await expect(service().createHold({ ...req, seatIds: [4] })).rejects.toMatchObject({ status: 422 });
    expect(await redis.exists(holdKey(1, 4))).toBe(0);
    expect(await countBookings(pool)).toBe(1);
  });

  it("get the original answer after the hold expired, and leave the new user's hold alone", async () => {
    const req = request(1, [1]);
    const first = await service().createHold(req);
    await lapse(pool, redis, first.bookingRef);
    const second = await service().createHold(request(2, [1]));
    const keys = await eventKeys();

    const replay = await service().createHold(req);
    expect(replay.bookingRef).toBe(first.bookingRef);
    expect(replay.expiresAt.getTime()).toBeLessThan(Date.now());
    expect(await redis.get(holdKey(1, 1))).toBe(second.bookingRef);
    expect(await eventKeys()).toEqual(keys);
    expect(await statusOf(pool, second.bookingRef)).toBe('PENDING');
    await expectClean();
  });
});

describe('when MySQL fails', () => {
  const down = () => {
    throw mysqlError('ECONNREFUSED');
  };
  /** Only the first COMMIT is replaced. The lookup after it works normally. */
  const firstCommit = (replacement: NonNullable<PoolHooks['commit']>): PoolHooks => {
    let commits = 0;
    return { commit: (conn) => (commits++ === 0 ? replacement(conn) : conn.commit()) };
  };

  it('answers 503 and releases everything, so a retry with the same key works', async () => {
    const req = request(1, [1, 2]);
    await expect(service({ connect: down }).createHold(req)).rejects.toMatchObject({
      status: 503,
      code: 'TRY_AGAIN',
      retryAfter: 2,
    });
    expect(await eventKeys()).toEqual([]);
    expect((await service().createHold(req)).bookingRef).toBeTruthy();
  });

  it('never deletes keys that now belong to another booking', async () => {
    const req = request(1, [1, 2]);
    const requestKey = holdRequestKey(1, 1, req.idempotencyKey);
    const connect = async () => {
      // My keys ran out while I was waiting, and another request took seat 1.
      await redis.set(holdKey(1, 1), 'other-booking');
      await redis.set(requestKey, 'other-booking|hash');
      down();
    };
    await expect(service({ connect }).createHold(req)).rejects.toMatchObject({ status: 503 });
    expect(await redis.mget(holdKey(1, 1), holdKey(1, 2), requestKey)).toEqual(['other-booking', null, 'other-booking|hash']);
    expect(await redis.zrange(userSeatsKey(1, 1), 0, -1)).toEqual(['1']);
  });

  it('COMMIT unknown, but the booking was saved: 201', async () => {
    const hooks = firstCommit(async (conn) => {
      await conn.commit();
      throw mysqlError('ECONNRESET');
    });
    const booking = await service(hooks).createHold(request(1, [1]));
    expect(await statusOf(pool, booking.bookingRef)).toBe('PENDING');
    expect(await redis.get(holdKey(1, 1))).toBe(booking.bookingRef);
  });

  it('COMMIT unknown, and nothing was saved: 503, and the keys are released', async () => {
    // The connection is destroyed after this, so MySQL rolls back.
    const hooks = firstCommit(async () => {
      throw mysqlError('ECONNRESET');
    });
    await expect(service(hooks).createHold(request(1, [1]))).rejects.toMatchObject({ status: 503 });
    expect(await eventKeys()).toEqual([]);
    expect(await countBookings(pool)).toBe(0);
  });

  it('COMMIT unknown, and the lookup fails too: 503, and nothing is released', async () => {
    const req = request(1, [1]);
    let connections = 0;
    const hooks: PoolHooks = {
      connect: () => {
        if (connections++ > 0) down();
      },
      commit: async () => {
        throw mysqlError('ECONNRESET');
      },
    };
    await expect(service(hooks).createHold(req)).rejects.toMatchObject({ status: 503 });
    expect(await eventKeys()).toEqual([holdKey(1, 1), holdRequestKey(1, 1, req.idempotencyKey), userSeatsKey(1, 1)].sort());
  });
});

describe('slow holds', () => {
  it('are refused once half of a short TTL is gone', async () => {
    const connect = async () => {
      await sleep(1100);
    };
    await expect(service({ connect }, 2).createHold(request(1, [1]))).rejects.toMatchObject({ status: 503 });
    expect(await eventKeys()).toEqual([]);
    expect(await countBookings(pool)).toBe(0);
  });

  it('a quick deadlock retry succeeds, and expires_at is earlier by the time spent', async () => {
    let attempts = 0;
    const begin: PoolHooks['begin'] = async (conn) => {
      if (attempts++ > 0) return conn.beginTransaction();
      await sleep(800);
      throw mysqlError('ER_LOCK_DEADLOCK');
    };
    const trace = { txAttempts: 0 };
    const { booking } = await persistHold(hookedPool(pool, { begin }), newHold(1, [1], { ttlMs: 10_000 }), trace);
    expect(trace.txAttempts).toBe(2);
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT TIMESTAMPDIFF(MICROSECOND, created_at, expires_at) / 1000 AS ms FROM bookings WHERE id = ?',
      [booking.id],
    );
    expect(Number(rows[0]!.ms)).toBeLessThanOrEqual(9_200);
    expect(Number(rows[0]!.ms)).toBeGreaterThan(5_000);
  });

  it('the time is checked again before a retry', async () => {
    const begin = async () => {
      await sleep(1100);
      throw mysqlError('ER_LOCK_DEADLOCK');
    };
    const trace = { txAttempts: 0 };
    const attempt = persistHold(hookedPool(pool, { begin }), newHold(1, [1], { ttlMs: 2000 }), trace);
    await expect(attempt).rejects.toMatchObject({ status: 503 });
    expect(trace.txAttempts).toBe(1);
  });

  it('a locked user row gives 503 within the time limit, not after 50 s', async () => {
    const blocker = await pool.getConnection();
    try {
      await blocker.beginTransaction();
      await blocker.query('SELECT id FROM users WHERE id = 1 FOR UPDATE');
      const startedAt = performance.now();
      // With a TTL of 4 s the limit is 2 s. Lock waits are whole seconds, which can add up to 1 s.
      await expect(service({}, 4).createHold(request(1, [1]))).rejects.toMatchObject({ status: 503 });
      expect(performance.now() - startedAt).toBeLessThan(3500);
      expect(await eventKeys()).toEqual([]);
    } finally {
      await blocker.rollback();
      blocker.release();
    }
  });
});

describe('when Redis is down', () => {
  it('answers 503 and writes nothing to MySQL', async () => {
    const dead = createRedis('redis://127.0.0.1:1/1');
    try {
      const holds = new HoldService({ pool, redis: dead, holdTtlSeconds: 300 });
      await expect(holds.createHold(request(1, [1]))).rejects.toMatchObject({ status: 503, code: 'TRY_AGAIN' });
      expect(await countBookings(pool)).toBe(0);
    } finally {
      dead.disconnect();
    }
  });
});

describe('Redis keys', () => {
  it("clearEventKeys removes only that event's keys", async () => {
    await service().createHold(request(1, [1, 2]));
    const others = [holdKey(2, 1), holdKey(11, 1), userSeatsKey(2, 1), 'bull:some-queue:meta'];
    for (const key of others) await redis.set(key, 'x');
    expect(await clearEventKeys(redis, 1)).toBe(4); // 2 seats, userseats, holdreq
    expect(await eventKeys()).toEqual([]);
    expect(await redis.exists(...others)).toBe(4);
    await redis.del(...others);
  });

  it('rebuildRedis restores every key from MySQL, and retries work again', async () => {
    const active = request(1, [1, 2]);
    const lapsed = request(2, [3]);
    const activeBooking = await service().createHold(active);
    const lapsedBooking = await service().createHold(lapsed);
    await lapse(pool, redis, lapsedBooking.bookingRef);
    await expireDueBookings(pool, redis);
    const before = await eventKeys();

    await clearEventKeys(redis, 1);
    await redis.set(holdKey(1, 2), 'wrong-booking');
    await redis.set(holdKey(1, 5), 'hold-in-flight'); // seat 5 is AVAILABLE in MySQL
    expect(await rebuildRedis(pool, redis, 1)).toEqual({ bookings: 1, holdKeysAdded: 1, holdKeysFixed: 1, requestKeys: 2 });

    expect(await eventKeys()).toEqual([...before, holdKey(1, 5)].sort());
    const { bookingRef } = activeBooking;
    expect(await redis.mget(holdKey(1, 1), holdKey(1, 2), holdKey(1, 5))).toEqual([bookingRef, bookingRef, 'hold-in-flight']);
    expect(await redis.pttl(holdKey(1, 1))).toBeLessThanOrEqual(305_000);
    expect(await redis.zrange(userSeatsKey(1, 1), 0, -1)).toEqual(['1', '2']);
    expect((await service().createHold(active)).bookingRef).toBe(bookingRef);
    expect((await service().createHold(lapsed)).bookingRef).toBe(lapsedBooking.bookingRef);
  });
});
