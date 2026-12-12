/**
 * Checks that no seat is oversold, that every seat agrees with its booking, and that no user is over the limit.
 * Usage: npm run check-invariants -- --db main|naive
 * Exit codes: 0 = clean, 1 = an invariant is violated, 2 = the check itself failed.
 * The separate code matters: without it, a lost DB connection would look like a proven oversell.
 */
export {};

async function main(): Promise<number> {
  // Imported here so that even a failed import ends in exit code 2.
  const { checkInvariants, createPool, databaseUrlFor } = await import('@seatlock/core');
  const { parseCheckArgs } = await import('./lib/args.js');

  const { db } = parseCheckArgs(process.argv.slice(2));
  const pool = createPool(databaseUrlFor(db, process.env), 1);
  try {
    const report = await checkInvariants(pool);
    if (report.events.length === 0) throw new Error('no seats found, so there is nothing to check. Run the seed first');

    console.log(`database: ${db}`);
    console.log(`oversold: ${report.oversold}`);
    for (const e of report.events) {
      console.log(
        `event ${e.eventId}: inventory=${e.inventory} confirmed_rows=${e.confirmedRows} distinct_booked_seats=${e.distinctSeats} held_seats=${e.heldSeats} pending_rows=${e.pendingRows}`,
      );
    }
    if (report.violations.length === 0) {
      console.log('OK: no violations');
      return 0;
    }
    for (const v of report.violations) console.log(`VIOLATION: ${v}`);
    return 1;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: Error & { code?: string }) => {
    console.error(`check-invariants could not run: ${err.message || err.code}`);
    process.exitCode = 2;
  },
);
