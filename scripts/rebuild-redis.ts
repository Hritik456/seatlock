/**
 * Restores one event's Redis keys (holds, per-user seats, hold retries) from MySQL, after Redis lost its data.
 * Usage: npm run rebuild-redis -- --event 1
 * Safe to run while the API is up.
 */
import { createPool, createRedis, databaseUrlFor, rebuildRedis, redisReady, redisUrl } from '@seatlock/core';
import { parseEventArgs } from './lib/args.js';

async function main(): Promise<void> {
  const { eventId } = parseEventArgs(process.argv.slice(2));
  const redis = createRedis(redisUrl(process.env));
  const pool = createPool(databaseUrlFor('main', process.env), 1);
  try {
    await redisReady(redis);
    const r = await rebuildRedis(pool, redis, eventId);
    console.log(`event ${eventId}: ${r.bookings} active holds checked`);
    console.log(`hold keys: ${r.holdKeysAdded} added, ${r.holdKeysFixed} fixed`);
    console.log(`retry keys (last 24 h): ${r.requestKeys} written`);
  } finally {
    redis.disconnect();
    await pool.end();
  }
}

main().catch((err: Error & { code?: string }) => {
  console.error(`Rebuild failed: ${err.message || err.code}`);
  process.exitCode = 1;
});
