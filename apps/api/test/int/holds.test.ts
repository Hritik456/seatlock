import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { clearEventKeys, loadConfig, redisReady, seedDatabase, signSession } from '@seatlock/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testDatabaseUrl, testPool } from '../../../../test/support/db.js';
import { testRedis, testRedisUrl } from '../../../../test/support/redis.js';
import { createApp } from '../../src/app.js';

const secret = 'test-secret-'.repeat(4);
const config = loadConfig({
  APP_ENV: 'test',
  SESSION_SECRET: secret,
  DATABASE_URL: testDatabaseUrl('TEST_DATABASE_URL'),
  REDIS_URL: testRedisUrl(),
});
const pool = testPool('TEST_DATABASE_URL');
const redis = testRedis();
const KEY = 'key-00000001';
let server: Server | undefined;
let base: string;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test responses are checked by the assertions
const json = async (res: Response): Promise<any> => res.json();
const bearer = async (userId: number) => ({ Authorization: `Bearer ${(await signSession(userId, secret)).token}` });

async function hold(userId: number, seatIds: unknown, key?: string, eventId = 1) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(await bearer(userId)) };
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return fetch(`${base}/events/${eventId}/holds`, { method: 'POST', headers, body: JSON.stringify({ seatIds }) });
}
const bookingKeys = () => redis.keys('*{event:*');

beforeAll(() => redisReady(redis));
beforeEach(async () => {
  await seedDatabase(pool, { eventId: 1, seats: 10, users: 3, reset: true });
  await clearEventKeys(redis, 1);
  // A new app per test, because the event data is cached.
  server?.close();
  const started = createApp({ config, pool, redis }).listen(0, '127.0.0.1');
  await new Promise((resolve) => started.once('listening', resolve));
  server = started;
  base = `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server?.close();
  redis.disconnect();
  await pool.end();
});

describe('POST /events/:id/holds', () => {
  it('holds seats, replays the same response, and reports conflicts', async () => {
    const first = await hold(1, [1, 2], KEY);
    expect(first.status).toBe(201);
    const body = await json(first);
    expect(body).toEqual({
      bookingId: expect.stringMatching(/^[0-9A-Z]{26}$/),
      expiresAt: expect.any(String),
      amountPaise: 500_000,
    });

    const replay = await hold(1, [1, 2], KEY);
    expect(replay.status).toBe(201);
    expect(await json(replay)).toEqual(body);
    expect((await hold(1, [3], KEY)).status).toBe(422);

    const conflict = await hold(2, [2, 3], 'key-00000002');
    expect(conflict.status).toBe(409);
    expect(await json(conflict)).toMatchObject({ error: { code: 'SEATS_UNAVAILABLE' }, conflicts: [2] });

    const limit = await hold(1, [4, 5, 6], 'key-00000003');
    expect(limit.status).toBe(409);
    expect((await json(limit)).error.code).toBe('LIMIT_REACHED');
  });

  it('rejects a missing or badly formed Idempotency-Key before touching Redis', async () => {
    for (const key of [undefined, 'short', 'a'.repeat(129), 'has space 1', 'has:colon:1', 'has{brace}1']) {
      const res = await hold(1, [1], key);
      expect(res.status).toBe(400);
      expect((await json(res)).error.message).toContain('Idempotency-Key');
    }
    expect(await bookingKeys()).toEqual([]);
  });

  it('rejects a bad seat list, a seat from another event and an unknown event before touching Redis', async () => {
    for (const seatIds of [[], [1, 1], [1, 2, 3, 4, 5], ['1'], 'x']) {
      expect((await hold(1, seatIds, KEY)).status).toBe(400);
    }
    const foreign = await hold(1, [1, 999], KEY);
    expect(foreign.status).toBe(400);
    expect((await json(foreign)).error.code).toBe('SEAT_NOT_IN_EVENT');
    expect((await hold(1, [1], KEY, 99)).status).toBe(404);
    expect(await bookingKeys()).toEqual([]);
  });

  it('answers 403 before the sale opens, and writes no key', async () => {
    await pool.query('UPDATE events SET sale_opens_at = NOW(3) + INTERVAL 1 HOUR');
    const res = await hold(1, [1], KEY);
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe('SALE_NOT_OPEN');
    expect(await bookingKeys()).toEqual([]);
  });

  it('needs a session, and a user that exists', async () => {
    const res = await fetch(`${base}/events/1/holds`, { method: 'POST', headers: { 'Idempotency-Key': KEY } });
    expect(res.status).toBe(401);
    expect((await hold(999, [1], KEY)).status).toBe(401);
    expect(await bookingKeys()).toEqual([]);
  });
});

describe('GET /bookings/:id', () => {
  it('shows the booking to its owner, and 404 to everyone else', async () => {
    const { bookingId } = await json(await hold(1, [1], KEY));
    const get = async (userId: number, id: string) => fetch(`${base}/bookings/${id}`, { headers: await bearer(userId) });

    const mine = await get(1, bookingId);
    expect(mine.status).toBe(200);
    expect(await json(mine)).toEqual({
      bookingId,
      eventId: 1,
      status: 'PENDING',
      expiresAt: expect.any(String),
      amountPaise: 250_000,
      seats: [{ id: 1, seatNo: 'A1' }],
    });
    expect((await get(2, bookingId)).status).toBe(404);
    expect((await get(1, 'nope')).status).toBe(404);
    expect((await fetch(`${base}/bookings/${bookingId}`)).status).toBe(401);
  });
});
