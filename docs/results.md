# Results: the safe endpoint does not oversell

All 6 runs held exactly 100 of the 100 seats offered, and oversold none. Requests for a seat that was already taken stopped
at Redis: at 2,000 users, **only 100 of 2,000 requests reached MySQL**.

## Naive vs safe, without an artificial delay

Every user asks for one of the same 100 seats at the same moment. Values are medians of 3 runs, with the range in brackets.

| Users (VUs) | | Naive, P1 | Naive, same session | **Safe** |
|---|---|---|---|---|
| | Commit | `0116e58` | `b73a90e` | `b73a90e` |
| 200 | **Oversold** | 8 (8–10) | 4 (3–9) | **0** (0–0) |
| | Seats taken | 100 | 100 | **100** |
| | 201 responses | 108 | 104 | **100** |
| | 5xx, all 3 runs | 0 | 0 | 0 |
| | p50 / p95 | 436 / 701 ms | 415 / 658 ms | 450 / 688 ms |
| 2,000 | **Oversold** | 30 (23–31) | 131 (20–187) | **0** (0–0) |
| | Seats taken | 100 | 100 | **100** |
| | 201 responses | 130 | 231 | **100** |
| | 5xx, all 3 runs | 0 | 243 | 0 |
| | p50 / p95 | 2359 / 3776 ms | 2016 / 3893 ms | 1787 / 3389 ms |

"Naive, P1" comes from [results-naive.md](results-naive.md). "Naive, same session" is a control: one naive run right before
each safe run, on the same commit and containers. The laptop is never equally busy twice, so compare latency and 5xx counts
only between the last two columns.

### The naive runs with a 20 ms delay

These are from P1 (`0116e58`). They are separate because `/holds` has no artificial delay, so they are not a fair comparison.

| Users (VUs) | Oversold (median) | Range |
|---|---|---|
| 200 | 13 | 10–34 |
| 2,000 | 340 | 39–351 |

## How many requests reached MySQL

| Users (VUs) | Hold requests per run | Opened a MySQL transaction | Share |
|---|---|---|---|
| 200 | 200 | 100 | 50% |
| 2,000 | 2,000 | 100 | 5% |

The number was the same in all 3 runs. It is the number of seats, not the number of users. Two sources agree in every run:

- the API log, which has one line per hold with the number of transactions it opened
- MySQL's own count of the first statement of the hold transaction (`performance_schema`)

No transaction had to be retried. Apart from the holds, each API process reads the event and its seat list at most once a
minute.

## Cross-checks

In all 6 safe runs, these four numbers were 100:

- 201 responses seen by k6
- PENDING bookings in MySQL
- seats with status HELD
- hold keys in Redis

Every request got a 201 or a 409. There was no 5xx and no timeout, so there was no gap to explain.

## Setup

| | |
|---|---|
| Date | 2026-12-12 |
| Commit measured | `b73a90e6e37e7ce2d89a9017204b6ebff6f650f1`, clean working tree |
| Machine | Intel Core i5-10210U (laptop), Windows 11. Docker has 4 CPUs and 5 GB RAM |
| Load generator | k6, **on the same machine**, inside the Compose network |
| Stack | Caddy, 1 API instance, 1 worker, MySQL 8.4, Redis 8.4 |
| DB pool size | API: 50 per database. Worker: 5 |
| Hold TTL | 300 s, so no hold expired during a run |
| Data | 1 event, 1,000 seats, 2,000 users. The database and the event's Redis keys were reset before every run |

To reproduce it: `bash scripts/measure-holds.sh`. The load profile is [load/holds-contention.js](../load/holds-contention.js).

## How to read these numbers

- **Safe is not clearly faster here.** At 200 users it was slightly slower than the control, and at 2,000 slightly faster.
  Both differences are smaller than the spread between runs. A single API process on a shared CPU limits both versions. What
  the Redis step saves is database work.
- **The control always ran first,** so any warm-up effect counts against the naive version.
- **Latency here is not a benchmark.** k6 and the stack share 4 CPUs.

## What an earlier attempt showed

A first attempt, on commit `4d6efd3`, doesn't count and is not in the tables. At 2,000 users, Caddy was killed for using more
than its 128 MB memory limit, and 1,713 clients got no response. It is still worth recording:

- 100 seats were held and none were oversold, but only 75 clients saw their 201. **The other 25 had a hold they didn't know
  about.**
- We then sent the original requests of all 100 holders again, with the same `Idempotency-Key`. Each one returned its original
  booking, and no new booking was created.

Caddy now has 256 MB, and all runs were repeated on the new commit.

**Known limit:** while the laptop was busier, trial runs at 2,000 users also had 261 to 769 responses with status 502, on both
endpoints. Node queues at most 511 new connections by default. When that queue overflowed, Caddy gave up connecting, so these
requests never reached the API. In two of the safe trial runs we looked up every affected user, and none had a booking.
Traffic control and 3 API replicas come in P4.

## Raw output

<details>
<summary>All 12 runs: k6 summary, check-invariants, then the cross-checks</summary>

```
sha=b73a90e6e37e7ce2d89a9017204b6ebff6f650f1 clean=yes
{"level":"info","message":"api listening","port":3000,"naive":true,"naive_delay_ms":0,"db_pool_size":50,"hold_ttl_seconds":300}
{"level":"info","message":"worker started","db_pool_size":5}
##### control: naive, no delay, vus=200 run=1
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:47:21.000Z.

vus=200 seats=100 users_per_seat=2
201 booked:      103
409 conflict:    97
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=415 ms p95=658 ms p99=671 ms max=673 ms
database: naive
oversold: 3
event 1: inventory=1000 confirmed_rows=103 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 3 active booking(s) on seats that were already taken
##### safe: vus=200 run=1
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:47:36.000Z.

vus=200 seats=100 users_per_seat=2
201 held:        100
409 conflict:    100
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=628 ms p95=1021 ms p99=1056 ms max=1060 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"409 SEATS_UNAVAILABLE":100,"201 HELD":100}
of 200 hold requests, 100 reached MySQL (100 transactions)
##### control: naive, no delay, vus=200 run=2
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:47:53.000Z.

vus=200 seats=100 users_per_seat=2
201 booked:      109
409 conflict:    91
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=330 ms p95=542 ms p99=559 ms max=574 ms
database: naive
oversold: 9
event 1: inventory=1000 confirmed_rows=109 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 9 active booking(s) on seats that were already taken
##### safe: vus=200 run=2
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:48:05.000Z.

vus=200 seats=100 users_per_seat=2
201 held:        100
409 conflict:    100
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=450 ms p95=676 ms p99=693 ms max=699 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"409 SEATS_UNAVAILABLE":100,"201 HELD":100}
of 200 hold requests, 100 reached MySQL (100 transactions)
##### control: naive, no delay, vus=200 run=3
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:48:23.000Z.

vus=200 seats=100 users_per_seat=2
201 booked:      104
409 conflict:    96
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=554 ms p95=903 ms p99=945 ms max=956 ms
database: naive
oversold: 4
event 1: inventory=1000 confirmed_rows=104 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 4 active booking(s) on seats that were already taken
##### safe: vus=200 run=3
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:48:36.000Z.

vus=200 seats=100 users_per_seat=2
201 held:        100
409 conflict:    100
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=439 ms p95=688 ms p99=704 ms max=710 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"201 HELD":100,"409 SEATS_UNAVAILABLE":100}
of 200 hold requests, 100 reached MySQL (100 transactions)
##### control: naive, no delay, vus=2000 run=1
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:48:53.000Z.

vus=2000 seats=100 users_per_seat=20
201 booked:      231
409 conflict:    1769
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2016 ms p95=4612 ms p99=4665 ms max=4714 ms
database: naive
oversold: 131
event 1: inventory=1000 confirmed_rows=231 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 131 active booking(s) on seats that were already taken
##### safe: vus=2000 run=1
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:49:12.000Z.

vus=2000 seats=100 users_per_seat=20
201 held:        100
409 conflict:    1900
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=1872 ms p95=3389 ms p99=4661 ms max=4715 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"201 HELD":100,"409 SEATS_UNAVAILABLE":1900}
of 2000 hold requests, 100 reached MySQL (100 transactions)
##### control: naive, no delay, vus=2000 run=2
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:49:38.000Z.

vus=2000 seats=100 users_per_seat=20
201 booked:      120
409 conflict:    1880
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2337 ms p95=3893 ms p99=4390 ms max=4523 ms
database: naive
oversold: 20
event 1: inventory=1000 confirmed_rows=120 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 20 active booking(s) on seats that were already taken
##### safe: vus=2000 run=2
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:49:56.000Z.

vus=2000 seats=100 users_per_seat=20
201 held:        100
409 conflict:    1900
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=1278 ms p95=2407 ms p99=2673 ms max=2717 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"409 SEATS_UNAVAILABLE":1900,"201 HELD":100}
of 2000 hold requests, 100 reached MySQL (100 transactions)
##### control: naive, no delay, vus=2000 run=3
Seeded naive: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:50:18.000Z.

vus=2000 seats=100 users_per_seat=20
201 booked:      287
409 conflict:    1470
5xx error:       243
no response:     0
other status:    0
late start:      0
latency:         p50=1352 ms p95=2766 ms p99=2841 ms max=2905 ms
database: naive
oversold: 187
event 1: inventory=1000 confirmed_rows=287 distinct_booked_seats=100 held_seats=0 pending_rows=0
VIOLATION: 187 active booking(s) on seats that were already taken
##### safe: vus=2000 run=3
Cleared 300 Redis keys of event 1.
Seeded main: event 1, 1000 seats, 2000 users.
Wrote 2000 tokens to load/.tokens.json, valid until 2026-12-13T09:50:37.000Z.

vus=2000 seats=100 users_per_seat=20
201 held:        100
409 conflict:    1900
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=1787 ms p95=4153 ms p99=4452 ms max=4571 ms
database: main
oversold: 0
event 1: inventory=1000 confirmed_rows=0 distinct_booked_seats=0 held_seats=100 pending_rows=100
OK: no violations
exit=0
mysql: PENDING bookings=100 other bookings=0
redis: hold keys=100
mysql: user locks taken=100
api log: {"409 SEATS_UNAVAILABLE":1900,"201 HELD":100}
of 2000 hold requests, 100 reached MySQL (100 transactions)
```

</details>
