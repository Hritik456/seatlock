import './db.js'; // loads .env
import { createRedis } from '@seatlock/core';
import type { Redis } from '@seatlock/core';

/** Tests delete keys, so they only accept a Redis database that the running stack doesn't use. */
export function testRedisUrl(): string {
  const url = process.env.TEST_REDIS_URL;
  if (!url) throw new Error('TEST_REDIS_URL is not set');
  if (!/^\/[1-9]\d*$/.test(new URL(url).pathname)) throw new Error('TEST_REDIS_URL must name a database other than 0, e.g. /1');
  return url;
}

export const testRedis = (): Redis => createRedis(testRedisUrl());
