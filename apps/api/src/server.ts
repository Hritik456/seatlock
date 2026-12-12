import { createPool, createRedis, loadConfig } from '@seatlock/core';
import { createApp } from './app.js';

const config = loadConfig(process.env);
const pool = createPool(config.DATABASE_URL, config.DB_POOL_SIZE);
// The API also starts without Redis. The seat map still works, and holds answer 503.
const redis = createRedis(config.REDIS_URL);
const naivePool =
  config.ENABLE_NAIVE && config.NAIVE_DATABASE_URL
    ? createPool(config.NAIVE_DATABASE_URL, config.DB_POOL_SIZE)
    : undefined;

const server = createApp({ config, pool, redis, naivePool }).listen(config.PORT, (err?: Error) => {
  if (err) throw err;
  console.log(
    JSON.stringify({
      level: 'info',
      message: 'api listening',
      port: config.PORT,
      naive: config.ENABLE_NAIVE,
      naive_delay_ms: config.NAIVE_DELAY_MS,
      db_pool_size: config.DB_POOL_SIZE,
      hold_ttl_seconds: config.HOLD_TTL_SECONDS,
    }),
  );
});

function shutdown(): void {
  server.close(async () => {
    redis.disconnect();
    await Promise.all([pool.end(), naivePool?.end()]);
    process.exit(0);
  });
  // close() keeps waiting for connections that were opened but never sent a request, and Caddy leaves some
  // of those behind after a spike. Give running requests 5 s, then drop whatever is left.
  setTimeout(() => server.closeAllConnections(), 5000).unref();
  // Last resort. Docker sends SIGKILL after 10 s anyway.
  setTimeout(() => process.exit(1), 8000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
