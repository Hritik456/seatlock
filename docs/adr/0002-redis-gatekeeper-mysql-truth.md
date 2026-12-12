# ADR 0002: Redis is the gatekeeper, MySQL is the source of truth

Status: accepted (P2)

## Context

When a sale opens, most requests ask for a seat that someone else already has. Two things must hold at the same time:

- A seat is never sold twice, whatever fails.
- The requests that can't win must not all end up in MySQL. Its connections are the scarcest resource here.

## Decision

A hold passes two gates.

1. **Redis decides who gets a seat.** One Lua script checks the retry key, the user's limit and every requested seat, then
   takes all the seats or none. Losing requests stop here.
2. **MySQL decides whether that is true.** The winner's transaction does
   `UPDATE seats ... WHERE status = 'AVAILABLE'` and checks the number of affected rows. Behind it, a UNIQUE index on
   `booking_seats.active_seat_id` rejects a second active booking for a seat.

MySQL never relies on Redis having been right. Every check in the Lua script is repeated in the transaction, so a lost
key, a wrong key or an empty Redis can cost time, but not a double booking.

## Alternatives

| Option | Why not |
|---|---|
| MySQL only, with `SELECT ... FOR UPDATE` | Correct, but every losing request takes a connection and waits for a row lock |
| Redis only | Fast, but a Redis data loss would lose bookings or sell seats twice |
| A distributed lock per seat (Redlock) | A lock can expire while its owner is still working, so MySQL would need the same checks anyway |
| A queue that handles one hold at a time | Simple and correct, but users would wait for an answer, and one slow hold would delay everyone behind it |

## Consequences

**When Redis is down, holds stop (503).** Falling back to MySQL alone would be safe, but it would send the whole rush to
the database at the worst moment.

**Redis and MySQL can disagree for a while.** The rules that keep this harmless:

- Redis keys outlive the MySQL hold by about 5 s, so a seat is not free in Redis while MySQL still holds it.
  `expires_at` subtracts the time the request already spent, because the Redis TTL started first.
- A key is deleted only if it still holds my own bookingRef.
- If the result of a COMMIT is unknown, the API looks the booking up. If that fails too, it keeps the keys and lets the TTL
  decide.
- `rebuild-redis` restores the keys from MySQL after a data loss.

**A lost response is harmless.** The same `Idempotency-Key` returns the same booking for 24 hours from Redis. If Redis lost
the key, MySQL still knows it.

**If the API dies between the Lua script and COMMIT,** the seat stays blocked until its Redis TTL ends (305 s by default).
A retry with the same key gets 409 `IN_PROGRESS` during that time. No booking exists, so nothing is oversold.

**Lock order has one exception.** The hold path updates `seats` before it inserts `booking_seats`. The insert takes a shared
lock on the seat row through the foreign key. Doing it first would bring back the deadlock described in
[ADR 0001](0001-naive-demo-isolated-database.md).
