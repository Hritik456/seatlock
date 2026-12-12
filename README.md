# SeatLock

A ticket booking engine for flash sales. The goal: never sell a seat twice, even when thousands of people click at the
same moment.

**Status:** P1 of 5 is done. The schema, guest sessions, the seat map API and a deliberately broken booking endpoint
exist. Safe holds come next (P2), then payments (P3), and then the waiting room and the live UI (P4).

## The problem

When a sale opens, far more people than there are seats try to book within a few seconds. The obvious code, "read the
seat's status, then write the booking", fails in four ways:

- **Overselling:** two requests both read "available" before either one writes.
- **Database overload:** every request, even a hopeless one, reaches the database.
- **Double charges:** users retry when a response is slow.
- **Ghost holds:** a user leaves the checkout page and the seat stays locked.

## Design

This is the target architecture. P1 runs one API instance and doesn't use Redis yet.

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
| `npm run test:int` | integration tests. They need the running stack, and use only the two `_test` databases |
| `npm run check-invariants -- --db main` | exit 0: no seat is oversold. Exit 1: violation. Exit 2: the check could not run |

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

## How this was built

I write the specs and acceptance tests, and Claude Code implements one phase at a time.
The prompts and the log are in [docs/ai-workflow](docs/ai-workflow/README.md).
