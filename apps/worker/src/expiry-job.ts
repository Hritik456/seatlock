import { expireDueBookings } from '@seatlock/core';
import type { Pool, Redis } from '@seatlock/core';
import { Queue, Worker } from 'bullmq';
import { Redis as BullRedis } from 'ioredis';

const QUEUE = 'expire-holds';
export const SCHEDULER_ID = 'expire-holds';

export interface ExpiryJobOptions {
  pool: Pool;
  redis: Redis;
  redisUrl: string;
  everyMs?: number;
  /** How often the schedule is written again. */
  repairMs?: number;
}

export interface ExpiryJob {
  queue: Queue;
  close(): Promise<void>;
}

const logError = (message: string) => (err: Error & { code?: string }) =>
  console.error(JSON.stringify({ level: 'error', message, error: err.name, code: err.code }));

/** Expires lapsed holds every 15 s. Any number of workers can run this at the same time. */
export async function startExpiryJob(options: ExpiryJobOptions): Promise<ExpiryJob> {
  const { pool, redis, redisUrl, everyMs = 15_000, repairMs = 60_000 } = options;

  // BullMQ needs its own connection: its commands must wait for Redis to come back, while ours fail fast.
  const connection = new BullRedis(redisUrl, { maxRetriesPerRequest: null });
  connection.on('error', () => {}); // the queue and the worker report it below
  const queue = new Queue(QUEUE, { connection });
  queue.on('error', logError('expiry queue error'));

  const schedule = () =>
    queue.upsertJobScheduler(
      SCHEDULER_ID,
      { every: everyMs },
      { name: 'sweep', opts: { removeOnComplete: 20, removeOnFail: 50 } },
    );
  await schedule();
  // The schedule itself lives in Redis. If Redis loses its data, nobody would expire holds any more, without any error.
  const repair = setInterval(() => void schedule().catch(logError('could not write the expiry schedule')), repairMs);

  const worker = new Worker(
    QUEUE,
    async () => {
      const expired = await expireDueBookings(pool, redis);
      if (expired > 0) console.log(JSON.stringify({ level: 'info', message: 'holds expired', bookings: expired }));
    },
    { connection },
  );
  worker.on('error', logError('expiry worker error'));
  worker.on('failed', (_job, err) => logError('expiry sweep failed')(err));

  return {
    queue,
    async close() {
      clearInterval(repair);
      await worker.close();
      await queue.close();
      connection.disconnect();
    },
  };
}
