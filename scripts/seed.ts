/**
 * Creates one event with seats and test users, and writes the users' session tokens to load/.tokens.json.
 * Usage: npm run seed -- --event 1 --seats 1000 --users 2000 --db main|naive [--reset]
 *
 * With --db main it also clears the event's Redis keys. Otherwise old holds would block seats that are free again.
 */
import { writeFile } from 'node:fs/promises';
import { clearEventKeys, createPool, createRedis, databaseUrlFor, redisReady, redisUrl, seedDatabase, signSession } from '@seatlock/core';
import { assertSeedAllowed, parseSeedArgs } from './lib/args.js';

const TOKENS_FILE = new URL('../load/.tokens.json', import.meta.url);

async function main(): Promise<void> {
  assertSeedAllowed(process.env.APP_ENV);
  const args = parseSeedArgs(process.argv.slice(2));
  const secret = process.env.SESSION_SECRET ?? '';
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');

  // The naive demo doesn't use Redis. Connect first, so that a missing Redis stops the seed before it wipes anything.
  const redis = args.db === 'main' ? createRedis(redisUrl(process.env)) : undefined;
  const pool = createPool(databaseUrlFor(args.db, process.env), 1);
  try {
    if (redis) await redisReady(redis);
    await seedDatabase(pool, args);
    if (redis) console.log(`Cleared ${await clearEventKeys(redis, args.eventId)} Redis keys of event ${args.eventId}.`);
  } finally {
    redis?.disconnect();
    await pool.end();
  }

  // User ids are 1..N in both databases, so one token file works for both.
  const now = new Date();
  const sessions = await Promise.all(Array.from({ length: args.users }, (_, i) => signSession(i + 1, secret, now)));
  const expiresAt = sessions[0]!.expiresAt.toISOString();
  await writeFile(TOKENS_FILE, JSON.stringify({ expiresAt, tokens: sessions.map((s) => s.token) }));
  console.log(`Seeded ${args.db}: event ${args.eventId}, ${args.seats} seats, ${args.users} users.`);
  console.log(`Wrote ${sessions.length} tokens to load/.tokens.json, valid until ${expiresAt}.`);
}

main().catch((err: Error & { code?: string }) => {
  console.error(`Seed failed: ${err.message || err.code}`);
  process.exitCode = 1;
});
