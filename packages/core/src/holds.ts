import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { BOOKING_COLUMNS, toBooking } from './bookings.js';
import type { BookingRecord } from './bookings.js';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from './db.js';
import { HttpError } from './errors.js';
import { EventCache } from './event-cache.js';
import { expireBooking, releaseExpired } from './expiry.js';
import type { ExpiredBooking } from './expiry.js';
import { holdSeats, releaseSeats, REDIS_GRACE_MS, saveHoldRequest } from './redis.js';
import type { HoldClaim, HoldSeatsResult, Redis } from './redis.js';
import { CommitUnknownError, LOCK_WAIT_SECONDS, withTransaction } from './transaction.js';

export interface HoldRequest {
  userId: number;
  eventId: number;
  seatIds: number[];
  idempotencyKey: string;
}

/** A hold on its way into MySQL. */
export interface NewHold extends HoldClaim {
  ttlMs: number;
  /** performance.now() from just before the Redis call. */
  startedAt: number;
}

/** What happened to one request, for the log line. */
export interface HoldTrace {
  bookingRef?: string;
  /** MySQL transactions opened. 0 means that Redis alone gave the answer. */
  txAttempts: number;
  replayed?: boolean;
  /** Why the answer was 503. */
  cause?: string;
}

const errorCode = (err: unknown) => (err as { code?: unknown } | null)?.code;
/** MySQL and network errors carry a code, and mysql2 marks a dead connection as fatal. Anything else is a bug. */
const isInfrastructureError = (err: unknown) =>
  typeof errorCode(err) === 'string' || (err as { fatal?: unknown } | null)?.fatal === true;

const tryAgain = (message: string) => new HttpError(503, 'TRY_AGAIN', message, {}, 2);
const limitReached = () => new HttpError(409, 'LIMIT_REACHED', 'You already have the maximum number of seats for this event');
const keyReused = () =>
  new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
const seatsTaken = (conflicts: number[]) =>
  new HttpError(409, 'SEATS_UNAVAILABLE', 'Some seats are already taken', { conflicts });

/** Seat order doesn't matter: [1,2] and [2,1] are the same request. */
export const hashHoldRequest = (eventId: number, seatIds: number[]): string =>
  createHash('sha256').update(JSON.stringify([eventId, [...seatIds].sort((a, b) => a - b)])).digest('hex');

/** A hold that takes longer than this is refused, rather than given to the user with little time left. */
const timeLimitMs = (ttlMs: number) => Math.min(10_000, ttlMs / 2);

function timeLeftMs(hold: NewHold): number {
  const left = timeLimitMs(hold.ttlMs) - (performance.now() - hold.startedAt);
  if (left <= 0) throw tryAgain('Holding the seats took too long. Please try again');
  return left;
}

async function lockUser(tx: PoolConnection, userId: number): Promise<void> {
  // Sent as text, not as a prepared statement, so that MySQL's statement counters show how many holds got here.
  const [rows] = await tx.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!rows[0]) throw new HttpError(401, 'UNAUTHENTICATED', 'A valid session is required');
}

async function expireStale(tx: PoolConnection, hold: NewHold): Promise<ExpiredBooking[]> {
  const [stale] = await tx.query<RowDataPacket[]>(
    `SELECT id FROM bookings
      WHERE user_id = ? AND event_id = ? AND status = 'PENDING' AND expires_at <= NOW(3)
      UNION
     SELECT b.id FROM booking_seats bs JOIN bookings b ON b.id = bs.booking_id
      WHERE bs.active_seat_id IN (?) AND b.status = 'PENDING' AND b.expires_at <= NOW(3)`,
    [hold.userId, hold.eventId, hold.seatIds],
  );
  if (stale.length === 0) return [];

  // Lock all the bookings before touching any seat. One at a time would break the lock order.
  const [locked] = await tx.query<RowDataPacket[]>('SELECT id FROM bookings WHERE id IN (?) ORDER BY id FOR UPDATE', [
    stale.map((r) => r.id),
  ]);
  const expired: ExpiredBooking[] = [];
  for (const row of locked) {
    const booking = await expireBooking(tx, Number(row.id));
    if (booking) expired.push(booking);
  }
  return expired;
}

export interface PersistedHold {
  booking: BookingRecord;
  /** True if this idempotency key already had a booking, so nothing new was written. */
  replayed: boolean;
  expired: ExpiredBooking[];
}

/**
 * Step 2 of the hold algorithm: the MySQL transaction. It is safe without Redis too.
 * Seat ids must be in ascending order.
 */
export function persistHold(pool: Pool, hold: NewHold, trace: HoldTrace = { txAttempts: 0 }): Promise<PersistedHold> {
  const { bookingRef, userId, eventId, seatIds } = hold;

  const beforeAttempt = () => {
    const left = timeLeftMs(hold);
    trace.txAttempts += 1;
    return Math.max(1, Math.min(LOCK_WAIT_SECONDS, Math.floor(left / 1000)));
  };

  const work = async (tx: PoolConnection): Promise<PersistedHold> => {
    await lockUser(tx, userId);

    // Before the limit check: a retry must find its own booking, not be refused because of it.
    const [previous] = await tx.query<RowDataPacket[]>(
      `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE user_id = ? AND idempotency_key = ?`,
      [userId, hold.idempotencyKey],
    );
    if (previous[0]) {
      const booking = toBooking(previous[0]);
      if (booking.requestHash !== hold.requestHash) throw keyReused();
      return { booking, replayed: true, expired: [] };
    }

    const expired = await expireStale(tx, hold);

    // Every active row counts, even one that has just expired. The user lock keeps this number stable.
    const [limits] = await tx.query<RowDataPacket[]>(
      `SELECT (SELECT max_per_user FROM events WHERE id = ?) AS max_per_user, COUNT(*) AS active
         FROM bookings b JOIN booking_seats bs ON bs.booking_id = b.id
        WHERE b.user_id = ? AND b.event_id = ? AND bs.active_seat_id IS NOT NULL`,
      [eventId, userId, eventId],
    );
    if (Number(limits[0]!.active) + seatIds.length > Number(limits[0]!.max_per_user)) throw limitReached();

    // The Redis keys have been running since startedAt. Subtracting the same time here keeps MySQL from outliving them.
    timeLeftMs(hold);
    const holdMs = hold.ttlMs - (performance.now() - hold.startedAt);
    const [inserted] = await tx.query<ResultSetHeader>(
      `INSERT INTO bookings (public_id, user_id, event_id, status, amount_paise, idempotency_key, request_hash, expires_at)
       SELECT ?, ?, ?, 'PENDING', COALESCE(SUM(price_paise), 0), ?, ?, NOW(3) + INTERVAL ? MICROSECOND
         FROM seats WHERE event_id = ? AND id IN (?)`,
      [bookingRef, userId, eventId, hold.idempotencyKey, hold.requestHash, Math.floor(holdMs) * 1000, eventId, seatIds],
    );
    const [rows] = await tx.query<RowDataPacket[]>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = ?`, [inserted.insertId]);
    const booking = toBooking(rows[0]!);

    // PRIMARY makes MySQL lock the seats in ascending id order.
    const [updated] = await tx.query<ResultSetHeader>(
      `UPDATE seats FORCE INDEX (PRIMARY) SET status = 'HELD', booking_id = ?, held_until = ?
        WHERE event_id = ? AND id IN (?) AND status = 'AVAILABLE'`,
      [booking.id, booking.expiresAt, eventId, seatIds],
    );
    if (updated.affectedRows !== seatIds.length) {
      const [taken] = await tx.query<RowDataPacket[]>(
        'SELECT id FROM seats WHERE id IN (?) AND NOT (booking_id <=> ?) ORDER BY id',
        [seatIds, booking.id],
      );
      throw seatsTaken(taken.map((r) => Number(r.id)));
    }

    // After the UPDATE on purpose. The foreign key takes a shared lock on the seat, and upgrading it can deadlock.
    try {
      await tx.query('INSERT INTO booking_seats (booking_id, seat_id, status) VALUES ?', [
        seatIds.map((id) => [booking.id, id, 'PENDING']),
      ]);
    } catch (err) {
      if (errorCode(err) !== 'ER_DUP_ENTRY') throw err;
      // The UNIQUE index on active_seat_id. Only reachable if seats.status was wrong.
      const [taken] = await tx.query<RowDataPacket[]>(
        'SELECT active_seat_id AS id FROM booking_seats WHERE active_seat_id IN (?) ORDER BY id',
        [seatIds],
      );
      throw seatsTaken(taken.map((r) => Number(r.id)));
    }
    return { booking, replayed: false, expired };
  };

  return withTransaction(pool, work, { beforeAttempt });
}

export interface HoldServiceOptions {
  pool: Pool;
  redis: Redis;
  holdTtlSeconds: number;
}

/** Redis decides quickly who gets a seat. MySQL makes the final decision. See "Hold algorithm" in docs/specs.md. */
export class HoldService {
  private readonly pool: Pool;
  private readonly redis: Redis;
  private readonly ttlMs: number;
  private readonly events: EventCache;

  constructor({ pool, redis, holdTtlSeconds }: HoldServiceOptions) {
    this.pool = pool;
    this.redis = redis;
    this.ttlMs = holdTtlSeconds * 1000;
    this.events = new EventCache(pool);
  }

  /** Returns the new booking, or the original one if this is a retry. */
  async createHold(request: HoldRequest, trace: HoldTrace = { txAttempts: 0 }): Promise<BookingRecord> {
    try {
      return await this.hold(request, trace);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (!isInfrastructureError(err)) throw err;
      trace.cause ??= String(errorCode(err) ?? 'CONNECTION_LOST');
      throw tryAgain('The booking system is busy. Please try again');
    }
  }

  private async hold({ userId, eventId, seatIds, idempotencyKey }: HoldRequest, trace: HoldTrace): Promise<BookingRecord> {
    const event = await this.events.get(eventId);
    if (!event.isSaleOpen()) throw new HttpError(403, 'SALE_NOT_OPEN', 'The sale has not started yet');
    if (seatIds.some((id) => !event.seatIds.has(id))) {
      throw new HttpError(400, 'SEAT_NOT_IN_EVENT', 'Every seat must belong to this event');
    }

    const hold: NewHold = {
      bookingRef: ulid(),
      userId,
      eventId,
      seatIds: [...seatIds].sort((a, b) => a - b),
      idempotencyKey,
      requestHash: hashHoldRequest(eventId, seatIds),
      ttlMs: this.ttlMs,
      startedAt: performance.now(),
    };

    let result: HoldSeatsResult;
    try {
      result = await holdSeats(this.redis, hold, this.ttlMs + REDIS_GRACE_MS, event.maxPerUser);
    } catch {
      // Fail closed. The script may have run without us seeing the answer, so also try to undo it.
      trace.cause = 'REDIS';
      await this.release(hold);
      throw tryAgain('Holds are not available right now. Please try again');
    }

    if (result.status === 'CONFLICT') throw seatsTaken(result.seatIds);
    if (result.status === 'LIMIT') throw limitReached();
    if (result.status === 'REPLAY') {
      if (result.requestHash !== hold.requestHash) throw keyReused();
      return this.replay(result.bookingRef, userId, trace);
    }
    return this.persist(hold, trace);
  }

  private async replay(bookingRef: string, userId: number, trace: HoldTrace): Promise<BookingRecord> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE public_id = ? AND user_id = ?`,
      [bookingRef, userId],
    );
    if (!rows[0]) throw new HttpError(409, 'IN_PROGRESS', 'The first request with this key is still running', {}, 1);
    const booking = toBooking(rows[0]);
    trace.bookingRef = booking.bookingRef;
    trace.replayed = true;
    await this.rememberRequest(booking);
    return booking;
  }

  private async persist(hold: NewHold, trace: HoldTrace): Promise<BookingRecord> {
    let saved: PersistedHold;
    try {
      saved = await persistHold(this.pool, hold, trace);
    } catch (err) {
      if (err instanceof CommitUnknownError) return this.resolveUnknownCommit(hold, trace);
      if (err instanceof HttpError && err.status === 503) trace.cause = 'TOO_SLOW';
      await this.release(hold);
      throw err;
    }

    const { booking, replayed, expired } = saved;
    trace.bookingRef = booking.bookingRef;
    trace.replayed = replayed;
    // Redis had lost this key and gave the retry a claim of its own.
    if (replayed) await this.release(hold);
    await Promise.all([this.rememberRequest(booking), releaseExpired(this.redis, expired)]);
    return booking;
  }

  private async resolveUnknownCommit(hold: NewHold, trace: HoldTrace): Promise<BookingRecord> {
    trace.cause = 'COMMIT_UNKNOWN';
    trace.bookingRef = hold.bookingRef;
    let booking: BookingRecord | undefined;
    try {
      booking = await withTransaction(this.pool, async (tx) => {
        // Waits until the lost transaction has ended, so "not found" below is a final answer.
        await lockUser(tx, hold.userId);
        const [rows] = await tx.query<RowDataPacket[]>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE public_id = ?`, [
          hold.bookingRef,
        ]);
        return rows[0] && toBooking(rows[0]);
      });
    } catch {
      // The hold may exist, so keep the keys. The TTL frees them if it doesn't.
      throw tryAgain('The booking system is busy. Please try again');
    }
    if (!booking) {
      await this.release(hold);
      throw tryAgain('The booking system is busy. Please try again');
    }
    await this.rememberRequest(booking);
    return booking;
  }

  /** Best effort, like every Redis call after the hold script: if it fails, the TTL frees the keys. */
  private async release(hold: NewHold): Promise<void> {
    await releaseSeats(this.redis, hold, hold.idempotencyKey).catch(() => {});
  }

  /** The booking is committed, so its holdreq key may now outlive the hold. */
  private async rememberRequest(booking: BookingRecord): Promise<void> {
    const { idempotencyKey, requestHash } = booking;
    if (!idempotencyKey || !requestHash) return;
    await saveHoldRequest(this.redis, { ...booking, idempotencyKey, requestHash }, booking.replayMs).catch(() => {});
  }
}
