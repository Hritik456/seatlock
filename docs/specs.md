# SeatLock: System Design

## 1. Problem

In a flash sale (concert or Tatkal-style tickets), tens of thousands of users try to grab a few thousand seats in the same second. A naive "read stock → write booking" flow causes four failures:

- **overselling** (a race condition)
- a **database meltdown** from too many connections and lock waits
- **duplicate charges** when users retry
- **ghost holds**: a user abandons checkout and the seat stays locked

The goal is zero oversell, a fast and honest response to every user, and idempotent payments.

**Non-goals for the MVP:** multi-region, real money (Razorpay test mode only), dynamic pricing, a resale marketplace, passwords or social login.

## 2. Requirements

| Type | Requirement |
|---|---|
| Functional | Events with seat maps; hold up to 4 seats for 5 min; checkout; pay; confirm; auto-release on expiry |
| Functional | A live seat map that updates for everyone; a waiting room when load exceeds capacity |
| Functional | Confirmation by email (Nodemailer) and push (FCM) |
| Functional | Guest sessions: a user enters a name and gets a signed session, with no password |
| Invariant | **A seat is BOOKED by at most one booking. Total confirmed seats never exceed inventory.** |
| Invariant | **One Idempotency-Key gives one booking. One payment event gives one state transition.** |
| Invariant | **A user never has more than `max_per_user` active seats in one event.** |
| Non-functional | The hold API must stay fast under a spike; MySQL should only see the requests that already won a hold |
| Non-functional | Stateless API instances (3 behind Caddy) that can scale horizontally |

## 3. Capacity estimate (test profile)

- **Spike:** 10,000 distinct users each send one hold request within about 10 s, so **~1,000 hold requests/s**. Redis handles this easily.
- **MySQL writes:** MySQL only sees the winning holds, which is **≤ 1,000 booking inserts in total** for 1,000 seats, not 10,000. This is the main point of the design.
- **Seat-map fan-out (design estimate, not a test target):** about 1,000 seat changes, each broadcast to roughly 10,000 sockets. Coalesce updates every 250 ms, which gives ~4 messages/s per client instead of 1,000.
- **How the spike is generated:** k6 uses an **arrival rate** (requests per second), not 10,000 parallel VUs. The dev machine gives Docker 4 CPUs and 5 GB RAM, which can't hold 10,000 VUs plus the stack. Results always state the arrival rate, the number of distinct users and the machine.

## 4. HLD

```mermaid
flowchart LR
  U[React client\nseat map, waiting room] --> C[Caddy LB]
  C --> A1[API 1] & A2[API 2] & A3[API 3]
  A1 & A2 & A3 -->|Lua holds, rate limit,\nwaiting room| R[(Redis 8.4)]
  A1 & A2 & A3 -->|tx: bookings, seats,\npayments, outbox| M[(MySQL 8.4)]
  RP[Razorpay test] -->|signed webhook| C
  M -->|outbox relay\nSKIP LOCKED| Q[[BullMQ]]
  Q --> W[Workers: expiry,\nemail, FCM, reconcile]
  W --> M
  R -->|pub/sub + Socket.IO\nRedis adapter| U
```

**Principle:** Redis is the gatekeeper on the hot path. MySQL is the source of truth for money and bookings. If Redis and MySQL ever disagree, MySQL wins and Redis gets rebuilt from it (`npm run rebuild-redis`).

## 5. LLD

### MySQL tables

`V1` creates users, events, seats, bookings and booking_seats. `V2` adds one index. `V3` creates the payment, outbox and device tables.

| Table | Migration | Key columns / constraints |
|---|---|---|
| users | V1 | id, name, email NULL (contact only, **not unique and never used to log in**) |
| events | V1 | id, name, starts_at, sale_opens_at, max_per_user TINYINT DEFAULT 4 |
| seats | V1 | id, event_id, seat_no, **price_paise INT**, status ENUM(AVAILABLE, HELD, BOOKED), booking_id NULL, held_until NULL; UNIQUE(event_id, seat_no); INDEX(event_id, status) |
| bookings | V1 | id, **public_id CHAR(26) UNIQUE** (a ULID, the `bookingRef`), user_id, event_id, status ENUM(PENDING, CONFIRMED, EXPIRED, RECONCILIATION_PENDING), amount_paise, idempotency_key NULL, request_hash NULL, expires_at NOT NULL; **UNIQUE(user_id, idempotency_key)**; INDEX(status, expires_at) |
| booking_seats | V1 | PK(booking_id, seat_id), status (copy of the booking status), `active_seat_id` **GENERATED ALWAYS AS (IF(status IN ('PENDING','CONFIRMED'), seat_id, NULL)) STORED** |
| booking_seats | **V2** | adds **UNIQUE(active_seat_id)** |
| payments | V3 | id, booking_id UNIQUE (one order per booking), user_id, idempotency_key, request_hash, razorpay_order_id UNIQUE NULL, razorpay_payment_id UNIQUE NULL, status ENUM(CREATING, CREATED, CAPTURED, REFUND_PENDING, REFUNDED), amount_paise, updated_at; UNIQUE(user_id, idempotency_key) |
| payment_events | V3 | event_id PRIMARY KEY (from the `x-razorpay-event-id` header), type, payload JSON, outcome, processed_at |
| outbox_events | V3 | id, type, aggregate_id, payload JSON, created_at, published_at NULL; INDEX(published_at, id) |
| outbox_deliveries | V3 | PK(outbox_id, channel), delivered_at. Durable dedup for the workers |
| device_tokens | V3 | user_id, token UNIQUE, platform, last_seen |

- Times are `DATETIME(3)` in UTC. **The MySQL clock decides expiry** (`NOW(3)`), never the app clock.
- Foreign keys use `RESTRICT`. MySQL doesn't allow cascades on the base column of a stored generated column.
- The client never sends a price. `amount_paise` is the sum of `seats.price_paise`, read on the server.

**The MySQL trick:** a `UNIQUE` index allows many `NULL`s. Only *active* rows get a non-NULL `active_seat_id`. So the DB itself rejects a second active booking for the same seat, even if the Redis logic has a bug. This is the last safety net.

### The naive demo lives in its own database

The "before" version needs a schema without the safety net, and it must stay reproducible after V2 exists.

- The database `seatlock_naive` is migrated by Flyway with `target=1`, so it never gets V2.
- `seatlock_naive_test` is also kept at `target=1`. The invariant test plants a double booking there, because `seatlock_test` rejects that row once V2 exists.
- The naive route uses only `NAIVE_DATABASE_URL`. It exists only when `ENABLE_NAIVE=1`, and the config refuses that flag when `APP_ENV=production`.

### Sessions

- `POST /auth/guest {name, email?}` always creates a **new** user and a signed token (HS256, 24 h). An email never logs anyone into an existing user.
- The token is sent only as an httpOnly, SameSite=Lax cookie (also `Secure` in production). It is never in the response body, which is `{id, name, expiresAt}`, so page JavaScript can't read it.
- Scripts and load tests send a token as `Authorization: Bearer`. They get it from the seed script.
- The seed script creates test users and writes their tokens to `load/.tokens.json` (gitignored).

### Redis keys (use the `{event:ID}` hash tag so a cluster keeps one event's keys on one shard)

| Key | Purpose |
|---|---|
| `hold:{event:42}:<seatId>` → bookingRef, `EX HOLD_TTL_SECONDS + 5` | seat hold. The 5 s grace makes Redis outlast the MySQL `expires_at` |
| `hold:{event:42}:<seatId>` → `sold:<bookingRef>`, no TTL | seat sold, so requests for sold seats still stop at Redis |
| `userseats:{event:42}:<userId>` ZSET (member = seatId, score = expiry ms, `+inf` once sold) | fast per-user limit |
| `holdreq:{event:42}:<userId>:<Idempotency-Key>` → bookingRef + request hash. The hold's TTL at first, 24 h after COMMIT | hold retries, also after the hold has expired |
| `rl:{userId}` | token bucket (e.g. 5 hold attempts/min) |
| `wait:{event:42}` ZSET (score = `waitseq:{event:42}` INCR) · `admit:{event:42}:<userId>` EX 600 | waiting room + admission ticket |
| channel `seats:{event:42}` | seat-change pub/sub |

`HOLD_TTL_SECONDS` defaults to 300 and is an env var, so tests can use a short hold. Redis runs with AOF on and `maxmemory-policy noeviction` (BullMQ needs it, and an evicted hold key would be a lost hold).

### Hold algorithm

0. **Validate before touching Redis:**
   - session, 1–4 distinct seat ids, and an `Idempotency-Key` of 8–128 characters from `[A-Za-z0-9_-]` (otherwise 400)
   - `sale_opens_at` has passed (403 `SALE_NOT_OPEN`)
   - every seat belongs to this event (400). Use a per-event seat list cached in the API process. The seats don't change after seeding, but the cache is refreshed every 60 s, because `sale_opens_at` and `max_per_user` can.
   - Generate the `bookingRef` (ULID) and start a monotonic timer.
1. **Redis Lua (`holdSeats.lua`, atomic):**
   1. If `holdreq` exists, return `REPLAY` with its bookingRef and hash.
   2. Drop expired members from `userseats`. If the count plus the new seats is over `max_per_user`, return `LIMIT`.
   3. Check every seat key with `EXISTS`. If any exists, return `CONFLICT` with the list.
   4. Otherwise SET the seat keys and `holdreq`, and add the seats to `userseats`. All of them expire after `HOLD_TTL_SECONDS + 5`.
   - Because a Lua script runs as one step, no other request can get in between.
2. **MySQL transaction (READ COMMITTED, set explicitly for every transaction):**
   1. `SELECT id FROM users WHERE id=? FOR UPDATE`. This serialises one user's holds only.
   2. Look up `(user_id, idempotency_key)`. If it exists, this is a replay that Redis no longer knew about. It must come before the limit check: a user who holds 3 seats and retries would otherwise get `LIMIT_REACHED` instead of their own booking.
   3. **Expire stale bookings.** Collect the PENDING bookings with `expires_at <= NOW(3)` that still own a requested seat, **and this user's own stale bookings in this event**. Lock them all in ascending id, then run `expireBooking` on each (below).
   4. Count the user's active seats in this event and check `max_per_user`. Count every PENDING and CONFIRMED row, without looking at `expires_at`. A booking that goes stale between 2.3 and 2.4 then still counts.
   5. **Check the elapsed time** since step 0. If it is over 10 s, or over half of `HOLD_TTL_SECONDS` if that is shorter, roll back and return 503. A much shorter hold is worse than a retry.
   6. `INSERT bookings(PENDING)` with `expires_at = NOW(3) + HOLD_TTL_SECONDS - elapsed`. The amount is the `SUM(price_paise)` of the seats.
   7. `UPDATE seats SET status='HELD', booking_id=?, held_until=? WHERE event_id=? AND id IN (...) AND status='AVAILABLE'`. **Require affected rows = number of seats.**
   8. Insert `booking_seats`, then COMMIT.
3. **After COMMIT:** set `holdreq` to 24 h, and release the Redis keys of the bookings that 2.3 expired. If Redis fails here, the client still gets its 201.
4. **If step 2 does not commit:** run `releaseSeats.lua`, then answer as in "Hold outcomes".

**Why step 2.3 exists:** if the hold only took over the expired seat row, the old booking would still be PENDING. Its `active_seat_id` would still be set, and V2's UNIQUE index would reject the new user. The user's own stale bookings are included because otherwise one user could own 4 expired but unswept seats plus 4 new ones, and a late payment could confirm both.

**Why `expires_at` subtracts the elapsed time:** the Redis TTL starts at the Lua call, but the INSERT can wait for a DB connection or a lock. Without the subtraction, a wait of more than 5 s would let the Redis key lapse before the MySQL hold. The MySQL clock still decides expiry. The app only measures a duration.

**Retries:** on a deadlock (1213) or a lock timeout (1205), send an explicit `ROLLBACK` and run the whole transaction again, up to 3 times. Error 1205 undoes only the statement, so without the `ROLLBACK` the old locks would stay. The timer is not reset, and the elapsed time is checked before every attempt. `innodb_lock_wait_timeout` is set to 3 s, or to the time that is left if that is shorter (minimum 1 s).

**`releaseSeats.lua` is compare-and-delete.** It deletes a seat key, its `userseats` member and `holdreq` only if they still belong to *my* bookingRef. A plain `DEL` could remove another user's hold if my request was slow and my key had already expired.

### Hold outcomes

| Outcome | Response | Redis keys |
|---|---|---|
| Lua says `CONFLICT` or `LIMIT` | 409 `SEATS_UNAVAILABLE` with `conflicts`, or 409 `LIMIT_REACHED` | none were written |
| MySQL finds a conflict or the limit | the same 409s | release seats, `userseats` members and `holdreq`, only if mine |
| MySQL fails, the retries are used up, or the hold took too long | 503 with `Retry-After` | the same release, so a retry with the same key starts fresh instead of getting `IN_PROGRESS` |
| COMMIT result unknown, the lookup finds the booking | 201 | keep |
| COMMIT result unknown, the lookup finds no booking | 503 | the same release |
| COMMIT result unknown, and **the lookup fails too** | 503 | **release nothing.** The hold may exist. The TTL frees the keys |
| Redis is down, or the Lua result is unknown | 503 | try to release. Otherwise the TTL frees them |

The lookup after an unknown COMMIT searches by `public_id`, but takes the user row lock first. That waits until the lost transaction has ended, so "no booking" is a safe answer.

### Replay

- Same key and same body: the original 201, also after the hold has expired (`expiresAt` is then in the past). One key never makes a second booking.
- Same key, different body: 422 `IDEMPOTENCY_KEY_REUSED`. The request hash covers the event id and the sorted seat ids.
- The first request is still running: 409 `IN_PROGRESS` with `Retry-After`.
- **`holdreq` outlives the hold.** With the hold's own TTL, a late retry could get 409 because someone else now holds the seat. It gets 24 h only after COMMIT: if the API crashed before COMMIT with a 24 h key in place, retries would get `IN_PROGRESS` for a day. A replay and the expiry job write the 24 h key again, in case the API crashed right after COMMIT.
- If Redis lost the key, step 2.2 finds the booking in MySQL. `UNIQUE(user_id, idempotency_key)` is the safety net behind it.

### `expireBooking(tx, bookingId)`: one function, used by the hold path and the expiry job

1. `UPDATE bookings SET status='EXPIRED' WHERE id=? AND status='PENDING' AND expires_at <= NOW(3)`. If 0 rows were affected, stop.
2. Set its `booking_seats` to EXPIRED.
3. `UPDATE seats SET status='AVAILABLE', booking_id=NULL, held_until=NULL WHERE booking_id=? AND status='HELD'`.
4. After COMMIT, run `releaseSeats.lua` with that booking's ref. Keep `holdreq`, because late replays need it.

The expiry job's schedule lives in Redis too. The worker writes it again every 60 s, so losing the Redis data can't stop expiry for good.

### `rebuild-redis --event <id>`

- **Seat and `userseats` keys:** from PENDING bookings that have not expired. It adds missing keys and fixes keys that disagree with MySQL. It leaves keys of seats that are AVAILABLE in MySQL alone, because they may belong to a hold that is still in flight.
- **`holdreq`:** from `idempotency_key` and `request_hash` of every booking of the last 24 h, including expired ones. Without it, a user's retry would conflict with their own restored hold.

### Lock order

Every transaction locks **existing rows** in this order: user → payment → bookings (ascending id) → booking_seats → seats (ascending id).

Inserting new `booking_seats` rows is the exception: the hold path does it *after* the `UPDATE seats`. The insert takes a shared lock on the parent seat row because of the foreign key. If it came first, two requests for one seat could both get that shared lock and then deadlock when upgrading it (see ADR 0001).

### Connection budget

MySQL runs with `max_connections=200`.

| Client | P2 | P4, naive on | P4, naive off |
|---|---|---|---|
| API | 2 pools × 50 = 100 | 3 replicas × 2 × 25 = 150 | 3 replicas × 50 = 150 |
| Worker | 5 | 2 × 5 = 10 | 2 × 5 = 10 |
| Scripts, tests, Flyway | about 25 | about 25 | about 25 |
| **Total** | **130** | **185** | **185** |

With P2's pool sizes, 3 replicas would need 300 connections for the API alone.

### State machine

```
seat:     AVAILABLE → HELD → BOOKED ;  HELD → AVAILABLE (expiry) ;  AVAILABLE → BOOKED (reconcile re-book only)
booking:  PENDING → CONFIRMED | EXPIRED
          EXPIRED → RECONCILIATION_PENDING (a payment was captured after expiry)
          RECONCILIATION_PENDING → CONFIRMED (re-booked) | EXPIRED (refunded)
payment:  CREATING → CREATED → CAPTURED → REFUND_PENDING → REFUNDED
```

Every transition is `UPDATE ... WHERE status = <expected>`, followed by an affected-row check. That is what makes it safe when the payment webhook and the expiry job race each other.

## 6. API contracts

| Method + route | Notes |
|---|---|
| `POST /auth/guest` body `{name, email?}` | creates a guest user. 201 `{id, name, expiresAt}`, with the session token in the cookie only |
| `GET /events/:id` · `GET /events/:id/seats` | seat map with `{id, seatNo, pricePaise, status}` per seat. From P4: a Redis-cached snapshot plus live deltas over the socket |
| `POST /events/:id/waitroom/join` · `GET /events/:id/waitroom/position` | returns position, or `admitted` once admitted |
| `POST /events/:id/holds` header `Idempotency-Key`, body `{seatIds}` | 201 `{bookingId, expiresAt, amountPaise}` (`bookingId` is the `public_id`), 409 `{conflicts}`, 403 `SALE_NOT_OPEN`, 409 `LIMIT_REACHED`. From P4 it also needs admission and the rate limit |
| `POST /bookings/:id/checkout` header `Idempotency-Key` | creates a Razorpay order. Replaying the same key returns the same response |
| `POST /webhooks/razorpay` | verify `X-Razorpay-Signature` (HMAC-SHA256 of the raw body), dedup by event id, then transition state |
| `GET /bookings/:id` | owner only. Anyone else gets 404 |
| `POST /naive/events/:id/book` body `{seatIds}` | demo only, behind `ENABLE_NAIVE=1` |
| Socket events | `seat:update {seatIds, status}` (coalesced 250 ms), `waitroom:position` |

## 7. Key flows

1. **Two users race for seat A12:**
   1. Both Lua calls run one after the other inside Redis. The first SETs the key, the second sees EXISTS and gets 409.
   2. Even if Redis were bypassed, the second MySQL UPDATE affects 0 rows, and the `active_seat_id` UNIQUE would also reject it.
2. **Pay vs expiry race:**
   1. The webhook does `UPDATE bookings SET status='CONFIRMED' WHERE id=? AND status='PENDING'`.
   2. The expiry worker does `... SET status='EXPIRED' WHERE ... AND status='PENDING'`.
   3. Exactly one of them affects 1 row. If the payment was captured but the booking is already EXPIRED, move it `EXPIRED → RECONCILIATION_PENDING`. The reconcile worker then re-books if **all** its seats are still AVAILABLE, or refunds.
3. **Webhook, in one transaction:**
   1. INSERT into `payment_events`. A duplicate key means we already handled it: return 200 and do nothing.
   2. Find the payment by Razorpay order id. Check that the amount and currency match.
   3. Update payment, booking, booking_seats and seats, and INSERT the outbox row. COMMIT.
   4. Any error rolls back the `payment_events` row too, so Razorpay's retry is processed properly. If the dedup row were committed on its own, a crash after it would lose the payment.
4. **Outbox:**
   1. The relay loops on `SELECT ... WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED` → push to BullMQ with `jobId = outbox-<id>` → set `published_at`.
   2. Workers dedup with `outbox_deliveries(outbox_id, channel)`. BullMQ's `jobId` dedup only lasts while the old job is still stored, so it isn't enough alone.
   3. A sweeper re-queues events that were published but have no delivery after a few minutes (for example, Redis lost the job).
   4. **Honest guarantee:** the booking transition happens exactly once. Email and push are at-least-once: a crash between "sent" and "recorded" can send one twice.

## 8. Failure handling

| Failure | Behaviour |
|---|---|
| API crash between the Redis hold and the MySQL commit | The Redis TTL frees the seat. Nothing was written to MySQL |
| API crash after the MySQL commit | The expiry job expires the PENDING booking and releases its seats |
| Client loses the hold response and retries | Same `Idempotency-Key` → the same booking, not a 409 on its own hold |
| Duplicate webhook | `payment_events.event_id` is the primary key, so the second one is a no-op returning 200 |
| Client retries checkout | The `payments` row returns the same order |
| API crash while creating the Razorpay order | The row stays CREATING. A later retry looks the order up by receipt (= booking `public_id`) before creating one |
| Redis down | Holds stop and return 503 "try again" (**fail closed**; a wrong booking is worse) |
| Redis loses data | MySQL still rejects double bookings. `rebuild-redis` restores the hold, sold, user and `holdreq` keys. The worker writes the expiry schedule again within 60 s |
| MySQL fails during a hold | 503. The Redis keys are released, so the same key can be retried at once |
| Worker crash | BullMQ redelivers; consumers dedup with `outbox_deliveries` |
| Invalid FCM token | Delete it from `device_tokens` |

## 9. Test matrix

| Area | Tests |
|---|---|
| Concurrency | 200 parallel holds on 1 seat → exactly 1 succeeds. 10k users on 1,000 seats → never more than 1,000 HELD, with the DB invariant query returning 0 violations |
| Stale holds | A new user takes a seat whose old booking has expired but hasn't been swept yet → succeeds, and the old booking is EXPIRED |
| Per-user limit | One user sends parallel holds for different seats → never more than `max_per_user`, also with the Redis key deleted |
| Idempotency | same key twice → 1 booking. Same webhook twice → 1 transition |
| Races | webhook and expiry fired at the same time, 100 runs → never CONFIRMED and EXPIRED together |
| Chaos | kill an API instance mid-hold; restart Redis; kill a worker mid-email |
| Load (k6) | naive DB version vs Redis version, same profile: oversold count, p95, req/s, error rate |
