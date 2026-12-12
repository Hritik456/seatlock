import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Redis } from 'ioredis';

export type { Redis } from 'ioredis';

/** Redis keys outlive the MySQL hold by this much, so a seat is never free in Redis while MySQL still holds it. */
export const REDIS_GRACE_MS = 5000;

/**
 * Commands fail at once when Redis is away, instead of waiting in a queue: holds must fail closed.
 * Nothing is resent after a reconnect either, because a late hold script could take seats nobody waits for.
 */
export function createRedis(url: string): Redis {
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 2000,
    commandTimeout: 5000,
    retryStrategy: (attempt) => Math.min(attempt * 100, 2000),
  });
  // ioredis emits an error for every reconnect attempt. One line per outage is enough.
  let reported = false;
  redis.on('error', (err: Error & { code?: string }) => {
    if (!reported) console.error(JSON.stringify({ level: 'error', message: 'redis unavailable', code: err.code ?? err.name }));
    reported = true;
  });
  redis.on('ready', () => {
    reported = false;
  });
  return redis;
}

/** For scripts and tests, which need a working connection before the first command. */
export function redisReady(redis: Redis): Promise<void> {
  if (redis.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    redis.once('ready', resolve);
    redis.once('error', reject);
  });
}

// All keys of one event share the hash tag {event:ID}, so a Redis cluster keeps them on one shard.
export const holdKey = (eventId: number, seatId: number) => `hold:{event:${eventId}}:${seatId}`;
export const userSeatsKey = (eventId: number, userId: number) => `userseats:{event:${eventId}}:${userId}`;
export const holdRequestKey = (eventId: number, userId: number, idempotencyKey: string) =>
  `holdreq:{event:${eventId}}:${userId}:${idempotencyKey}`;

function loadScript(name: string) {
  // ../lua is the same folder from src/ and from dist/.
  const source = readFileSync(new URL(`../lua/${name}.lua`, import.meta.url), 'utf8');
  return { source, sha: createHash('sha1').update(source).digest('hex') };
}
const scripts = {
  hold: loadScript('holdSeats'),
  release: loadScript('releaseSeats'),
  restore: loadScript('restoreHold'),
};

async function run(redis: Redis, name: keyof typeof scripts, keys: string[], args: (string | number)[]): Promise<unknown> {
  const { source, sha } = scripts[name];
  try {
    return await redis.evalsha(sha, keys.length, ...keys, ...args);
  } catch (err) {
    if (!(err as Error).message.startsWith('NOSCRIPT')) throw err;
    return redis.eval(source, keys.length, ...keys, ...args);
  }
}

/** The seats one bookingRef owns, or tries to own. */
export interface SeatClaim {
  bookingRef: string;
  eventId: number;
  userId: number;
  seatIds: number[];
}

export interface HoldClaim extends SeatClaim {
  idempotencyKey: string;
  requestHash: string;
}

export type HoldSeatsResult =
  | { status: 'OK' }
  | { status: 'LIMIT' }
  | { status: 'CONFLICT'; seatIds: number[] }
  | { status: 'REPLAY'; bookingRef: string; requestHash: string };

export async function holdSeats(redis: Redis, claim: HoldClaim, ttlMs: number, maxPerUser: number): Promise<HoldSeatsResult> {
  const { eventId, userId, seatIds } = claim;
  const keys = [
    holdRequestKey(eventId, userId, claim.idempotencyKey),
    userSeatsKey(eventId, userId),
    ...seatIds.map((id) => holdKey(eventId, id)),
  ];
  const args = [claim.bookingRef, claim.requestHash, ttlMs, maxPerUser, ...seatIds];
  const [status, ...rest] = (await run(redis, 'hold', keys, args)) as [string, ...string[]];
  switch (status) {
    case 'OK':
    case 'LIMIT':
      return { status };
    case 'CONFLICT':
      return { status, seatIds: rest.map(Number) };
    case 'REPLAY': {
      const [bookingRef = '', requestHash = ''] = (rest[0] ?? '').split('|');
      return { status, bookingRef, requestHash };
    }
    default:
      throw new Error(`Unexpected holdSeats result: ${status}`);
  }
}

/** Pass an idempotency key to delete the holdreq key too. An expired hold keeps it, because late replays need it. */
export async function releaseSeats(redis: Redis, claim: SeatClaim, idempotencyKey?: string): Promise<number> {
  const { eventId, userId, seatIds } = claim;
  const keys = [userSeatsKey(eventId, userId), ...seatIds.map((id) => holdKey(eventId, id))];
  if (idempotencyKey !== undefined) keys.push(holdRequestKey(eventId, userId, idempotencyKey));
  return Number(await run(redis, 'release', keys, [claim.bookingRef, ...seatIds]));
}

export async function restoreHold(redis: Redis, claim: SeatClaim, ttlMs: number): Promise<{ added: number; fixed: number }> {
  const { eventId, userId, seatIds } = claim;
  const keys = [userSeatsKey(eventId, userId), ...seatIds.map((id) => holdKey(eventId, id))];
  const [added, fixed] = (await run(redis, 'restore', keys, [claim.bookingRef, ttlMs, ...seatIds])) as [number, number];
  return { added, fixed };
}

/** Only call this for a booking that exists in MySQL. MySQL is the source of truth, so this overwrites. */
export async function saveHoldRequest(redis: Redis, claim: Omit<HoldClaim, 'seatIds'>, ttlMs: number): Promise<void> {
  if (ttlMs <= 0) return;
  const key = holdRequestKey(claim.eventId, claim.userId, claim.idempotencyKey);
  await redis.set(key, `${claim.bookingRef}|${claim.requestHash}`, 'PX', ttlMs);
}

/** Deletes one event's booking keys. Never FLUSHDB: BullMQ and the other events share this Redis. */
export async function clearEventKeys(redis: Redis, eventId: number): Promise<number> {
  let deleted = 0;
  for (const prefix of ['hold', 'userseats', 'holdreq']) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:{event:${eventId}}:*`, 'COUNT', 1000);
      cursor = next;
      if (keys.length > 0) deleted += await redis.unlink(...keys);
    } while (cursor !== '0');
  }
  return deleted;
}
