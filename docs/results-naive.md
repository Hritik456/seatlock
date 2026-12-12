# Results: the naive endpoint oversells

Every run oversold, including the runs with no artificial delay.

100 seats were offered. "Oversold" is the number of confirmed bookings on seats that someone else had already booked.
Each row is 3 runs.

| Users (VUs) | Delay | Users per seat | Oversold (median) | Range |
|---|---|---|---|---|
| 200 | 20 ms | 2 | **13** | 10–34 |
| 2,000 | 20 ms | 20 | **340** | 39–351 |
| 200 | 0 ms | 2 | **8** | 8–10 |
| 2,000 | 0 ms | 20 | **30** | 23–31 |

## Setup

| | |
|---|---|
| Date | 2026-12-12 |
| Commit measured | `0116e586e76b6a86a12958dcf8cb87c95164311c`, clean working tree |
| Machine | Intel Core i5-10210U (laptop), Windows 11. Docker has 4 CPUs and 5 GB RAM |
| Load generator | k6, **on the same machine**, inside the Compose network |
| Stack | Caddy, 1 API instance, MySQL 8.4 |
| DB pool size | 50 connections |
| Data | 1 event, 1,000 seats, 2,000 users. `seatlock_naive` was reseeded before every run |

Each VU is a different user and sends one request for one seat, `seat = (VU - 1) % 100`. All VUs start at the same
moment. The script is [load/naive-oversell.js](../load/naive-oversell.js).

## All runs

| Delay | VUs | Run | 201 | 409 | 5xx | Confirmed rows | Seats booked | Oversold | p50 | p95 |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 ms | 200 | 1 | 113 | 87 | 0 | 113 | 100 | 13 | 500 ms | 820 ms |
| 20 ms | 200 | 2 | 110 | 90 | 0 | 110 | 100 | 10 | 415 ms | 689 ms |
| 20 ms | 200 | 3 | 134 | 66 | 0 | 134 | 100 | 34 | 407 ms | 621 ms |
| 20 ms | 2000 | 1 | 451 | 1230 | 319 | 451 | 100 | 351 | 7902 ms | 8924 ms |
| 20 ms | 2000 | 2 | 440 | 1555 | 5 | 440 | 100 | 340 | 6040 ms | 6698 ms |
| 20 ms | 2000 | 3 | 139 | 1861 | 0 | 139 | 100 | 39 | 2526 ms | 4240 ms |
| 0 ms | 200 | 1 | 108 | 92 | 0 | 108 | 100 | 8 | 436 ms | 730 ms |
| 0 ms | 200 | 2 | 108 | 92 | 0 | 108 | 100 | 8 | 390 ms | 617 ms |
| 0 ms | 200 | 3 | 110 | 90 | 0 | 110 | 100 | 10 | 474 ms | 701 ms |
| 0 ms | 2000 | 1 | 123 | 1877 | 0 | 123 | 100 | 23 | 2610 ms | 4561 ms |
| 0 ms | 2000 | 2 | 130 | 1870 | 0 | 130 | 100 | 30 | 2359 ms | 3776 ms |
| 0 ms | 2000 | 3 | 131 | 1869 | 0 | 131 | 100 | 31 | 2316 ms | 3725 ms |

Two checks hold in all 12 runs, so the client and the database agree:

- 201 responses = confirmed `booking_seats` rows
- oversold = 201 responses − distinct booked seats

No request went without a response, and every VU started on time.

## How to read these numbers

- **The delay is not the cause.** Without it, the gap between the read and the write is only a few database round trips,
  and that is already enough to oversell.
- **The DB pool limits the race.** Each API process has 50 connections, so at most 50 statements run at once and the
  other requests wait. A different pool size would give different numbers.
- **The results vary a lot.** At 2,000 VUs with a 20 ms delay, the three runs gave 351, 340 and 39. The two high runs
  were also much slower (p50 of 6 to 8 s, against 2.5 s). The exact count depends on timing. That it is above 0 doesn't.
- **The 5xx responses are overload, not booking errors.** Two runs had 319 and 5 of them. The Caddy log shows the same
  324 requests as 502s, and 314 of those were timeouts while connecting to the single API instance. None of them left a
  confirmed booking.
- **Latency here is not a benchmark.** k6 and the stack share 4 CPUs.

## Raw output

<details>
<summary>All 12 runs: k6 summary, then check-invariants</summary>

```
sha=0116e586e76b6a86a12958dcf8cb87c95164311c clean=yes
{"level":"info","message":"api listening","port":3000,"naive":true,"naive_delay_ms":20,"db_pool_size":50}
##### delay=20 vus=200 run=1
vus=200 seats=100 users_per_seat=2
201 booked:      113
409 conflict:    87
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=500 ms p95=820 ms p99=844 ms max=852 ms
database: naive
oversold: 13
event 1: inventory=1000 confirmed_rows=113 distinct_booked_seats=100
VIOLATION: 13 active booking(s) on seats that were already taken
exit=1
##### delay=20 vus=200 run=2
vus=200 seats=100 users_per_seat=2
201 booked:      110
409 conflict:    90
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=415 ms p95=689 ms p99=705 ms max=707 ms
database: naive
oversold: 10
event 1: inventory=1000 confirmed_rows=110 distinct_booked_seats=100
VIOLATION: 10 active booking(s) on seats that were already taken
exit=1
##### delay=20 vus=200 run=3
vus=200 seats=100 users_per_seat=2
201 booked:      134
409 conflict:    66
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=407 ms p95=621 ms p99=660 ms max=674 ms
database: naive
oversold: 34
event 1: inventory=1000 confirmed_rows=134 distinct_booked_seats=100
VIOLATION: 34 active booking(s) on seats that were already taken
exit=1
##### delay=20 vus=2000 run=1
vus=2000 seats=100 users_per_seat=20
201 booked:      451
409 conflict:    1230
5xx error:       319
no response:     0
other status:    0
late start:      0
latency:         p50=7902 ms p95=8924 ms p99=8987 ms max=9049 ms
database: naive
oversold: 351
event 1: inventory=1000 confirmed_rows=451 distinct_booked_seats=100
VIOLATION: 351 active booking(s) on seats that were already taken
exit=1
##### delay=20 vus=2000 run=2
vus=2000 seats=100 users_per_seat=20
201 booked:      440
409 conflict:    1555
5xx error:       5
no response:     0
other status:    0
late start:      0
latency:         p50=6040 ms p95=6698 ms p99=6751 ms max=6797 ms
database: naive
oversold: 340
event 1: inventory=1000 confirmed_rows=440 distinct_booked_seats=100
VIOLATION: 340 active booking(s) on seats that were already taken
exit=1
##### delay=20 vus=2000 run=3
vus=2000 seats=100 users_per_seat=20
201 booked:      139
409 conflict:    1861
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2526 ms p95=4240 ms p99=5013 ms max=5174 ms
database: naive
oversold: 39
event 1: inventory=1000 confirmed_rows=139 distinct_booked_seats=100
VIOLATION: 39 active booking(s) on seats that were already taken
exit=1
{"level":"info","message":"api listening","port":3000,"naive":true,"naive_delay_ms":0,"db_pool_size":50}
##### delay=0 vus=200 run=1
vus=200 seats=100 users_per_seat=2
201 booked:      108
409 conflict:    92
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=436 ms p95=730 ms p99=744 ms max=746 ms
database: naive
oversold: 8
event 1: inventory=1000 confirmed_rows=108 distinct_booked_seats=100
VIOLATION: 8 active booking(s) on seats that were already taken
exit=1
##### delay=0 vus=200 run=2
vus=200 seats=100 users_per_seat=2
201 booked:      108
409 conflict:    92
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=390 ms p95=617 ms p99=632 ms max=643 ms
database: naive
oversold: 8
event 1: inventory=1000 confirmed_rows=108 distinct_booked_seats=100
VIOLATION: 8 active booking(s) on seats that were already taken
exit=1
##### delay=0 vus=200 run=3
vus=200 seats=100 users_per_seat=2
201 booked:      110
409 conflict:    90
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=474 ms p95=701 ms p99=715 ms max=716 ms
database: naive
oversold: 10
event 1: inventory=1000 confirmed_rows=110 distinct_booked_seats=100
VIOLATION: 10 active booking(s) on seats that were already taken
exit=1
##### delay=0 vus=2000 run=1
vus=2000 seats=100 users_per_seat=20
201 booked:      123
409 conflict:    1877
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2610 ms p95=4561 ms p99=5684 ms max=5747 ms
database: naive
oversold: 23
event 1: inventory=1000 confirmed_rows=123 distinct_booked_seats=100
VIOLATION: 23 active booking(s) on seats that were already taken
exit=1
##### delay=0 vus=2000 run=2
vus=2000 seats=100 users_per_seat=20
201 booked:      130
409 conflict:    1870
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2359 ms p95=3776 ms p99=4906 ms max=5202 ms
database: naive
oversold: 30
event 1: inventory=1000 confirmed_rows=130 distinct_booked_seats=100
VIOLATION: 30 active booking(s) on seats that were already taken
exit=1
##### delay=0 vus=2000 run=3
vus=2000 seats=100 users_per_seat=20
201 booked:      131
409 conflict:    1869
5xx error:       0
no response:     0
other status:    0
late start:      0
latency:         p50=2316 ms p95=3725 ms p99=3851 ms max=4147 ms
database: naive
oversold: 31
event 1: inventory=1000 confirmed_rows=131 distinct_booked_seats=100
VIOLATION: 31 active booking(s) on seats that were already taken
exit=1
```

</details>
