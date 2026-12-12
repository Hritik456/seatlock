import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool, PoolConnection } from './db.js';

export const LOCK_WAIT_SECONDS = 3;
const MAX_RETRIES = 3;

/** The connection failed during COMMIT, so nobody knows whether the transaction was saved. */
export class CommitUnknownError extends Error {
  constructor(cause: unknown) {
    super('The result of COMMIT is unknown', { cause });
    this.name = 'CommitUnknownError';
  }
}

// Error 1213 rolls back the whole transaction. Error 1205 rolls back only the statement.
const isRetryable = (err: unknown) =>
  ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes((err as { code?: string } | null)?.code ?? '');

export interface TransactionOptions {
  /** Runs before every attempt and returns the lock wait in whole seconds. Throw here to stop retrying. */
  beforeAttempt?: () => number;
}

/**
 * Runs `work` in a READ COMMITTED transaction, and retries it on a deadlock or a lock timeout.
 * `work` can run more than once, so it must not have side effects outside the transaction.
 */
export async function withTransaction<T>(
  pool: Pool,
  work: (tx: PoolConnection) => Promise<T>,
  { beforeAttempt = () => LOCK_WAIT_SECONDS }: TransactionOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    let usable = true;
    try {
      // Without SESSION or GLOBAL, the isolation level applies to the next transaction only.
      await conn.query("SET @@SESSION.innodb_lock_wait_timeout = ?, @@transaction_isolation = 'READ-COMMITTED'", [
        beforeAttempt(),
      ]);
      await conn.beginTransaction();
      const result = await work(conn);
      try {
        await conn.commit();
      } catch (err) {
        usable = false;
        throw new CommitUnknownError(err);
      }
      return result;
    } catch (err) {
      // Always explicit: after a lock timeout, the transaction is still open and still holds its locks.
      if (usable) {
        await conn.rollback().catch(() => {
          usable = false;
        });
      }
      if (!isRetryable(err) || attempt > MAX_RETRIES) throw err;
    } finally {
      if (usable) conn.release();
      else conn.destroy();
    }
    await sleep(Math.random() * 20 * attempt);
  }
}
