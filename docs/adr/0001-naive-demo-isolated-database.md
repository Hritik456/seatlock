# ADR 0001: The naive demo lives in its own database

Status: accepted (P1)

## Context

The README needs a measured "before": a booking endpoint that really oversells. The main schema is built to prevent
exactly that. From P2, the migration `V2` adds a UNIQUE index on `booking_seats.active_seat_id`, and MySQL then rejects
a second active booking for the same seat. If the demo shared that schema, it would stop overselling, and the "before"
result could not be reproduced.

## Decision

- The naive endpoint uses only `seatlock_naive`. Flyway migrates that database with `target=1`, so it never gets `V2`.
- `seatlock_naive_test` is a second V1-only database. The test that plants a double booking needs one, because
  `seatlock_test` will reject the planted row from P2 on. Using a separate database also keeps tests away from demo data.
- The route exists only when `ENABLE_NAIVE=1`. The config refuses that flag when `APP_ENV=production`.

## Why the naive route uses autocommit statements

The route reads the seat status, waits `NAIVE_DELAY_MS`, then runs three separate statements: insert the booking, insert
`booking_seats`, update the seat. They are not wrapped in a transaction.

Inserting into `booking_seats` takes a shared lock on the parent seat row, because of the foreign key. In a transaction,
that lock is held until COMMIT. Two racing requests would both hold it, and then both need an exclusive lock for the
UPDATE. MySQL resolves that deadlock by killing one of them. Part of the race would show up as 500 errors, and the demo
would measure deadlocks instead of the read-then-write bug.

## A plain transaction is not a fix

It would be wrong to conclude that the demo only fails because it has no transaction. We ran both interleavings with two
connections, inside transactions, at the default isolation level (REPEATABLE READ):

| Interleaving | Result |
|---|---|
| Both read AVAILABLE. A writes and commits. Then B writes and commits. | **Oversold by 1**, with no error |
| Both read AVAILABLE. Both insert `booking_seats`. Both update. | One succeeds, the other fails with a deadlock (1213) |

A plain `SELECT` takes no lock, so both requests can read AVAILABLE. An `UPDATE` without a condition on the old status
then overwrites whatever the other request did. The deadlock in the second case is a side effect of the foreign key. It
depends on timing, so it protects nothing.

What does fix it is checking and writing in one step: `UPDATE ... WHERE status = 'AVAILABLE'` followed by an affected-row
check, or a locking read (`SELECT ... FOR UPDATE`). The UNIQUE index backs that up. P2 builds the safe version.

## Consequences

- The oversell can be reproduced at any later commit.
- Compose runs Flyway four times at startup. Each run takes a few seconds and then exits.
- Users created by `POST /auth/guest` exist only in the main database. The naive route answers 400 `USER_NOT_SEEDED` for
  them, so the demo needs tokens from the seed script.
