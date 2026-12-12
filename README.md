# SeatLock

A ticket booking engine for flash sales. The goal: never sell a seat twice, even when thousands of people click at the
same moment.

**Status:** P2 of 5 is done. Seats can be held safely under load, and expired holds are released. Payments come next (P3),
then the waiting room and the live UI (P4).

**Result:** 2,000 users asked for the same 100 seats at the same moment. Exactly 100 seats were held, none were oversold, and
only 100 of the 2,000 requests reached MySQL. [How it works](#how-zero-oversell-works)

## The problem

When a sale opens, far more people than there are seats try to book within a few seconds. The obvious code, "read the
seat's status, then write the booking", fails in four ways:

- **Overselling:** two requests both read "available" before either one writes.
- **Database overload:** every request, even a hopeless one, reaches the database.
- **Double charges:** users retry when a response is slow.
- **Ghost holds:** a user leaves the checkout page and the seat stays locked.

## Design

This is the target architecture. Today there is one API instance and one worker, which expires holds.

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

Redis decides quickly who gets a seat. MySQL is the source of truth. The full design is in [docs/specs.md](docs/specs.md).

## Run it

You need Docker and Node.js 22.

1. Copy `.env.example` to `.env` and set these values. The passwords must be URL-safe, for example from
   `openssl rand -hex 16`.

   | Variable | Local value |
   |---|---|
   | `APP_ENV` | `development` |
   | `SESSION_SECRET` | at least 32 random characters |
   | `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD` | random |
   | `DATABASE_URL` | `mysql://seatlock:<MYSQL_PASSWORD>@127.0.0.1:3307/seatlock` |
   | `NAIVE_DATABASE_URL` | the same, ending in `/seatlock_naive` |
   | `TEST_DATABASE_URL` | the same, ending in `/seatlock_test` |
   | `NAIVE_TEST_DATABASE_URL` | the same, ending in `/seatlock_naive_test` |
   | `REDIS_URL` | `redis://127.0.0.1:6380/0` |
   | `TEST_REDIS_URL` | `redis://127.0.0.1:6380/1` |
   | `ENABLE_NAIVE` | `1` to turn on the naive demo |

2. Start the stack and seed both databases:

   ```
   npm install
   docker compose up -d --build
   npm run seed -- --event 1 --seats 1000 --users 2000 --db main --reset
   npm run seed -- --event 1 --seats 1000 --users 2000 --db naive --reset
   ```

3. Open <http://localhost:8100/events/1/seats>.

| Command | What it does |
|---|---|
| `npm test` | unit tests |
| `npm run test:int` | integration tests. They need the running stack, and use only the two `_test` databases and Redis database 1 |
| `npm run check-invariants -- --db main` | checks for oversold seats, seats that disagree with their booking, and users over the limit. Exit 0: clean. Exit 1: violation. Exit 2: the check could not run |
| `npm run rebuild-redis -- --event 1` | restores the event's Redis keys from MySQL after a data loss |
| `bash scripts/measure-holds.sh` | the load test behind the results below. It resets both demo databases |

## Why naive fails

`POST /naive/events/:id/book` reads the seat status, waits 20 ms, then writes the booking. The delay stands in for real
work, such as a price check. Nothing stops a second request from reading "available" in between.

Measured with 100 seats, where every user asks for one seat at the same moment (median of 3 runs):

| Users | Oversold, 20 ms delay | Oversold, no delay |
|---|---|---|
| 200 | **13** | **8** |
| 2,000 | **340** | **30** |

All 12 runs oversold, even without the delay. The exact counts vary between runs.
[docs/results-naive.md](docs/results-naive.md) has every run, the setup and the limits of this test.

To reproduce it:

```
npm run seed -- --db naive --reset
docker compose run --rm -e VUS=200 k6 run /load/naive-oversell.js
npm run check-invariants -- --db naive
```

In Git Bash, set `MSYS_NO_PATHCONV=1` first. Otherwise it rewrites `/load/...` into a Windows path.

Wrapping the writes in a plain transaction doesn't fix this.
[ADR 0001](docs/adr/0001-naive-demo-isolated-database.md) shows why, and why the demo has its own database.

## How zero-oversell works

`POST /events/:id/holds` reserves up to 4 seats for 5 minutes. Redis decides quickly who gets a seat, and MySQL checks that
decision.

**1. Redis: all the seats or none.** A Lua script runs as one step, so no other request can get in between the check and the
write. This is the core of [holdSeats.lua](packages/core/lua/holdSeats.lua):

```lua
for i = 3, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then result[#result + 1] = ARGV[i + 2] end
end
if #result > 1 then return result end   -- someone has one of these seats: 409, and MySQL is never asked

for i = 3, #KEYS do
  redis.call('SET', KEYS[i], ref, 'PXAT', expiry)
end
```

**2. MySQL: check and write in one statement.** The naive version reads first and writes later. Here the condition is part of
the write, and the transaction rolls back unless every seat was updated:

```sql
UPDATE seats SET status = 'HELD', booking_id = ?, held_until = ?
 WHERE event_id = ? AND id IN (?) AND status = 'AVAILABLE';
-- affected rows must equal the number of seats
```

**3. The last safety net.** `active_seat_id` is the seat id while a booking is active, and NULL otherwise. Even if the first
two steps were wrong, MySQL would reject a second active booking for the same seat:

```sql
ALTER TABLE booking_seats ADD UNIQUE KEY uq_booking_seats_active_seat (active_seat_id);
```

The tests switch these layers off one at a time. Without Redis, 200 parallel requests for one seat still give one booking.

### Naive vs safe

100 seats, every user asks for one at the same moment, no artificial delay, median of 3 runs on the same commit:

| Users | Version | Oversold | Seats taken | Requests that reached MySQL |
|---|---|---|---|---|
| 200 | naive | **4** | 100 | all |
| 200 | safe | **0** | 100 | 100 of 200 |
| 2,000 | naive | **131** | 100 | all that reached the API |
| 2,000 | safe | **0** | 100 | 100 of 2,000 |

The oversell count differs from the table above because it depends on timing, and these are separate runs.
[docs/results.md](docs/results.md) has every run, the latency, the commits and the limits of this test.

### When something fails

- **The response gets lost:** retrying with the same `Idempotency-Key` returns the same booking. In one test run the load
  balancer crashed, and 25 users had a hold they didn't know about. All of them got it back this way.
- **Redis is down:** holds stop with 503. A wrong booking would be worse.
- **MySQL fails:** 503, and the Redis keys are released, so the same request can be sent again.
- **The user walks away:** a worker releases expired holds every 15 seconds.

[ADR 0002](docs/adr/0002-redis-gatekeeper-mysql-truth.md) explains why Redis and MySQL share the work this way.

## How this was built

I write the specs and acceptance tests, and Claude Code implements one phase at a time.
The prompts and the log are in [docs/ai-workflow](docs/ai-workflow/README.md).
