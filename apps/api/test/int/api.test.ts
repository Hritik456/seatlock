import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, seedDatabase, signSession } from '@seatlock/core';
import type { RowDataPacket } from '@seatlock/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testDatabaseUrl, testPool } from '../../../../test/support/db.js';
import { testRedis, testRedisUrl } from '../../../../test/support/redis.js';
import { createApp } from '../../src/app.js';

const secret = 'test-secret-'.repeat(4);
const env = {
  APP_ENV: 'test',
  SESSION_SECRET: secret,
  DATABASE_URL: testDatabaseUrl('TEST_DATABASE_URL'),
  NAIVE_DATABASE_URL: testDatabaseUrl('NAIVE_TEST_DATABASE_URL'),
  ENABLE_NAIVE: '1',
  NAIVE_DELAY_MS: '0',
  REDIS_URL: testRedisUrl(),
};
const pool = testPool('TEST_DATABASE_URL');
const naivePool = testPool('NAIVE_TEST_DATABASE_URL');
const redis = testRedis();
const servers: Server[] = [];

async function start(overrides: Record<string, string> = {}): Promise<string> {
  const app = createApp({ config: loadConfig({ ...env, ...overrides }), pool, redis, naivePool });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let base: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test responses are checked by the assertions
const json = async (res: Response): Promise<any> => res.json();
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const book = (seatIds: number[], headers: Record<string, string> = {}) =>
  post(`${base}/naive/events/1/book`, { seatIds }, headers);
const bearer = async (userId: number, now?: Date) => ({
  Authorization: `Bearer ${(await signSession(userId, secret, now)).token}`,
});

beforeAll(async () => {
  base = await start();
});
beforeEach(async () => {
  const options = { eventId: 1, seats: 10, users: 3, reset: true };
  await seedDatabase(pool, options);
  await seedDatabase(naivePool, options);
});
afterAll(async () => {
  for (const s of servers) s.close();
  redis.disconnect();
  await Promise.all([pool.end(), naivePool.end()]);
});

describe('POST /auth/guest', () => {
  it('creates a user and puts the token only in an httpOnly cookie', async () => {
    const res = await post(`${base}/auth/guest`, { name: ' Asha ', email: 'asha@example.com' });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ id: 4, name: 'Asha', expiresAt: expect.any(String) });

    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^seatlock_session=/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Secure');
    expect(text).not.toContain(cookie.split(/[=;]/)[1]);
  });

  it('marks the cookie Secure in production', async () => {
    const prod = await start({ APP_ENV: 'production', ENABLE_NAIVE: '0' });
    const res = await post(`${prod}/auth/guest`, { name: 'Asha' });
    expect(res.headers.get('set-cookie')).toContain('Secure');
  });

  it('creates a new user every time, even for the same email', async () => {
    const body = { name: 'Asha', email: 'asha@example.com' };
    const first = await json(await post(`${base}/auth/guest`, body));
    const second = await json(await post(`${base}/auth/guest`, body));
    expect(second.id).not.toBe(first.id);
  });

  it('rejects a missing name, a bad email and malformed JSON with the error envelope', async () => {
    for (const body of [{}, { name: '  ' }, { name: 'Asha', email: 'nope' }, '{bad json']) {
      const res = await post(`${base}/auth/guest`, body);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toEqual({
        code: 'INVALID_REQUEST',
        message: expect.any(String),
        request_id: res.headers.get('x-request-id'),
      });
    }
  });
});

describe('events', () => {
  it('returns the event and its seat map', async () => {
    expect(await (await fetch(`${base}/events/1`)).json()).toMatchObject({ id: 1, maxPerUser: 4 });
    const { seats } = await json(await fetch(`${base}/events/1/seats`));
    expect(seats).toHaveLength(10);
    expect(seats[0]).toEqual({ id: 1, seatNo: 'A1', pricePaise: 250_000, status: 'AVAILABLE' });
  });

  it('answers 404 for an unknown event and 400 for a bad id', async () => {
    for (const path of ['/events/99', '/events/99/seats']) expect((await fetch(base + path)).status).toBe(404);
    expect((await fetch(`${base}/events/abc`)).status).toBe(400);
  });
});

describe('sessions on a protected route', () => {
  it('answers 401 for a missing, bad or expired token', async () => {
    const expired = await bearer(1, new Date(Date.now() - 25 * 60 * 60 * 1000));
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: 'Basic abc' }, expired]) {
      const res = await book([1], headers as Record<string, string>);
      expect(res.status).toBe(401);
      expect((await json(res)).error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('accepts both a Bearer token and the cookie', async () => {
    const { token } = await signSession(2, secret);
    expect((await book([1], await bearer(1))).status).toBe(201);
    expect((await book([2], { Cookie: `seatlock_session=${token}` })).status).toBe(201);
  });
});

describe('POST /naive/events/:id/book', () => {
  it('books a free seat, then answers 409 for it', async () => {
    const res = await book([1, 2], await bearer(1));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ bookingId: expect.stringMatching(/^[0-9A-Z]{26}$/), amountPaise: 500_000 });

    const [seats] = await naivePool.query<RowDataPacket[]>('SELECT status FROM seats WHERE id IN (1, 2)');
    expect(seats.map((s) => s.status)).toEqual(['BOOKED', 'BOOKED']);

    const conflict = await book([2, 3], await bearer(2));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'SEATS_UNAVAILABLE' }, conflicts: [2] });
  });

  it('writes only to the naive database', async () => {
    await book([1], await bearer(1));
    const [rows] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM bookings');
    expect(rows).toEqual([{ n: 0 }]);
  });

  it('rejects bad seat lists, seats outside the event and users that were not seeded', async () => {
    for (const seatIds of [[], [1, 1], [1, 2, 3, 4, 5], [999]]) {
      expect((await book(seatIds, await bearer(1))).status).toBe(400);
    }
    const res = await book([1], await bearer(12345));
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('USER_NOT_SEEDED');
  });

  it('does not exist when ENABLE_NAIVE is off', async () => {
    const off = await start({ ENABLE_NAIVE: '0' });
    expect((await post(`${off}/naive/events/1/book`, { seatIds: [1] }, await bearer(1))).status).toBe(404);
  });
});
