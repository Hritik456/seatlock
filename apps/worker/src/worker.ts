import { createPool, createRedis, loadWorkerConfig } from '@seatlock/core';
import { startExpiryJob } from './expiry-job.js';

const config = loadWorkerConfig(process.env);
const pool = createPool(config.DATABASE_URL, config.DB_POOL_SIZE);
const redis = createRedis(config.REDIS_URL);

const job = await startExpiryJob({ pool, redis, redisUrl: config.REDIS_URL });
console.log(JSON.stringify({ level: 'info', message: 'worker started', db_pool_size: config.DB_POOL_SIZE }));

async function shutdown(): Promise<void> {
  // Last resort. Docker sends SIGKILL after 10 s anyway.
  setTimeout(() => process.exit(1), 8000).unref();
  await job.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
