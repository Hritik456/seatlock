import { HttpError, hashHoldRequest, holdKey, ulid, userSeatsKey } from '@seatlock/core';
import type { NewHold, Pool, PoolConnection, Redis, RowDataPacket } from '@seatlock/core';

let counter = 0;
export const newKey = (): string => `test-key-${++counter}`;

/** A hold as HoldService would pass it to persistHold(), for tests that bypass Redis. */
export function newHold(userId: number, seatIds: number[], overrides: Partial<NewHold> = {}): NewHold {
  const sorted = [...seatIds].sort((a, b) => a - b);
  return {
    bookingRef: ulid(),
    userId,
    eventId: 1,
    seatIds: sorted,
    idempotencyKey: newKey(),
    requestHash: hashHoldRequest(1, sorted),
    ttlMs: 300_000,
    startedAt: performance.now(),
    ...overrides,
  };
}

export interface PoolHooks {
  /** Runs before a transaction gets its connection. Throw to make MySQL fail. */
  connect?: () => Promise<void> | void;
  /** Replaces BEGIN. */
  begin?: (conn: PoolConnection) => Promise<void>;
  /** Replaces COMMIT. */
  commit?: (conn: PoolConnection) => Promise<void>;
}

function withOverrides<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy(target, {
    get(_, prop) {
      if (typeof prop === 'string' && overrides[prop]) return overrides[prop];
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A pool whose transactions can fail at a chosen point. Plain pool.query() calls are not affected. */
export function hookedPool(pool: Pool, { connect, begin, commit }: PoolHooks): Pool {
  return withOverrides(pool, {
    getConnection: async () => {
      await connect?.();
      const conn = await pool.getConnection();
      return withOverrides(conn, {
        beginTransaction: begin && (() => begin(conn)),
        commit: commit && (() => commit(conn)),
      });
    },
  });
}

export const mysqlError = (code: string): Error => Object.assign(new Error(code), { code });

/** Makes a hold look expired, in MySQL and in Redis, without waiting. No job has swept it yet. */
export async function lapse(pool: Pool, redis: Redis, bookingRef: string): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT b.user_id, b.event_id, bs.seat_id FROM bookings b JOIN booking_seats bs ON bs.booking_id = b.id WHERE b.public_id = ?',
    [bookingRef],
  );
  await pool.query('UPDATE bookings SET expires_at = NOW(3) - INTERVAL 1 SECOND WHERE public_id = ?', [bookingRef]);
  for (const r of rows) {
    await redis.del(holdKey(r.event_id, r.seat_id));
    await redis.zrem(userSeatsKey(r.event_id, r.user_id), r.seat_id);
  }
}

export async function statusOf(pool: Pool, bookingRef: string): Promise<string | undefined> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT status FROM bookings WHERE public_id = ?', [bookingRef]);
  return rows[0]?.status;
}

export async function seatStatus(pool: Pool, seatId: number): Promise<string> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT status FROM seats WHERE id = ?', [seatId]);
  return rows[0]!.status;
}

export async function countBookings(pool: Pool): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM bookings');
  return Number(rows[0]!.n);
}

/** Settles all promises. Any rejection that is not an HttpError is thrown, because the caller did not expect it. */
export async function settle<T>(promises: Promise<T>[]): Promise<{ ok: T[]; errors: HttpError[] }> {
  const ok: T[] = [];
  const errors: HttpError[] = [];
  for (const r of await Promise.allSettled(promises)) {
    if (r.status === 'fulfilled') ok.push(r.value);
    else if (r.reason instanceof HttpError) errors.push(r.reason);
    else throw r.reason;
  }
  return { ok, errors };
}
