import { parseArgs } from 'node:util';
import type { DbTarget } from '@seatlock/core';

function toCount(name: string, value: string, max: number): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > max) throw new Error(`--${name} must be a whole number from 1 to ${max}`);
  return n;
}

function toDb(value: string): DbTarget {
  if (value !== 'main' && value !== 'naive') throw new Error('--db must be "main" or "naive"');
  return value;
}

export function parseSeedArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      event: { type: 'string', default: '1' },
      seats: { type: 'string', default: '1000' },
      users: { type: 'string', default: '2000' },
      db: { type: 'string', default: 'main' },
      reset: { type: 'boolean', default: false },
    },
  });
  return {
    eventId: toCount('event', values.event, 1_000_000),
    seats: toCount('seats', values.seats, 100_000),
    users: toCount('users', values.users, 100_000),
    db: toDb(values.db),
    reset: values.reset,
  };
}

export function parseCheckArgs(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { db: { type: 'string', default: 'main' } } });
  return { db: toDb(values.db) };
}

export function parseEventArgs(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { event: { type: 'string', default: '1' } } });
  return { eventId: toCount('event', values.event, 1_000_000) };
}

/** The seed creates fake users and can wipe the database, so APP_ENV must be set and must not be production. */
export function assertSeedAllowed(appEnv: string | undefined): void {
  if (appEnv !== 'development' && appEnv !== 'test') {
    throw new Error('The seed only runs when APP_ENV is "development" or "test"');
  }
}
