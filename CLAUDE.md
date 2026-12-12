# SeatLock

A high-concurrency ticket booking engine. It never oversells, handles payments idempotently and shows a live seat map.
The full design is in `docs/specs.md`. Read only the sections the current phase prompt asks for.

## Stack (do not change without an ADR in docs/adr/)
- Node.js 22, TypeScript strict, Express, npm workspaces
- MySQL 8.4 + Flyway (`db/migrations/V<n>__desc.sql`), through `mysql2` with hand-written parameterised SQL. No ORM
- Redis 8.4 for Lua holds, rate limiting, the waiting room, BullMQ and pub/sub
- Socket.IO with `@socket.io/redis-adapter`
- Razorpay in **test mode** only
- Nodemailer, plus Firebase Admin SDK for FCM
- React + TypeScript + Vite + Tailwind for `apps/web`
- Vitest, k6 (the `grafana/k6` image, run inside the compose network)
- Docker Compose with a Caddy load balancer (3 API replicas from P4)

## Layout
- `apps/api`: REST + Socket.IO
- `apps/worker`: outbox relay, expiry, email, FCM, reconcile
- `apps/web`: seat map and checkout
- `packages/core`: config, DB pool, Redis client, Lua scripts and booking logic shared by api and worker
- `db/migrations`, `load/`, `docs/`, `scripts/`

## Local ports (my other local projects use the defaults)
- Caddy 8100 · MySQL 3307 · Redis 6380 · Mailpit 8025

## Commands
- `docker compose up -d` · `npm run seed -- --event 1 --seats 1000 --users 2000`
- `npm test` · `npm run test:int` · `npm run check-invariants`
- `docker compose run --rm k6 run /load/<scenario>.js`

## Invariants (never break)
- A seat is BOOKED by at most one booking. Confirmed seats never exceed inventory.
- A user never has more than `max_per_user` active seats in one event. MySQL makes the final check.
- One `Idempotency-Key` produces one booking. One Razorpay event id produces one state transition.
- Every state change is a conditional `UPDATE ... WHERE status = <expected>` followed by an affected-row check. Never read-then-write. (The naive demo breaks this on purpose, in its own database.)
- Redis is the hot-path gatekeeper. MySQL is the source of truth, and the `booking_seats.active_seat_id` UNIQUE index is the last safety net.
- Delete a Redis hold key only if its value is still your own bookingRef (compare-and-delete in Lua).
- Lock order for existing rows: user → payment → bookings → booking_seats → seats, with ids ascending. Exception: the hold path inserts new `booking_seats` rows after it updates `seats`.
- Never call Razorpay, email or FCM inside a DB transaction. Side effects go through `outbox_events`, then BullMQ.
- The webhook's dedup row and its state change commit in the same transaction.
- Redis keys for one event share the hash tag `{event:ID}`.
- If Redis is unavailable, holds fail closed (503).
- Money is stored in paise (INT). Never trust a price sent by the client.
- `ENABLE_NAIVE=1` and fake providers are refused when `APP_ENV=production`.

## Conventions
- Error envelope: `{ error: { code, message, request_id } }`. Seat conflicts return 409 with `{conflicts:[seatIds]}` as well.
- Config comes from env vars, validated with zod. `.env.example` is kept up to date.
- Never log session tokens, keys, webhook payloads or emails.
- Each phase ends with passing tests, an updated README section, and a row in `docs/ai-workflow/log.md`.
