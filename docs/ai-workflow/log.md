# AI Workflow Log

After each phase, fill one row. The token and cost numbers come from `/cost` in Claude Code at the end of the session.

| Phase | Date | Sessions | Tokens (in / out) | Cost | Plan changes I made | Bugs I caught in review | Done-when passed? |
|---|---|---|---|---|---|---|---|
| P1 | 2026-12-12 | 1 | 197k in (+ 3.03M cache reads) / 90k out | subscription | Flyway exec-form commands, checked inside the databases. k6 SharedArray and expired-token stop. Exit code 2 for a failed check. 201s cross-checked against DB rows. Measure only on a clean commit | | Yes |
| P2 | 2026-12-12 | 1 | 277k in (+ 9.52M cache reads) / 165k out | subscription | `holdreq` outlives the hold (24 h) and is rebuilt. 503 instead of 409 when MySQL fails, with the keys released. `expires_at` subtracts the time already spent. A user's own stale bookings expire first. The worker restores its own schedule. Short lock waits. Reseeding clears the event's Redis keys. Count how many requests reach MySQL | Plans were reviewed in a second Claude chat, and I passed the findings on. The Caddy memory crash was found by the load test. | Yes |
| P3 | | | | | | | |
| P4 | | | | | | | |
| P5 | | | | | | | |
| P6 | | | | | | | |

## Notes per phase

<!-- What surprised you, what you'd explain in an interview, prompt changes that helped -->

### P1
- Sonnet for the repo setup, Opus for planning and implementation. Token numbers come from the session transcript and include the repo setup.

### P2
- Model: Opus. Tokens come from the transcript.
- The first measured run failed in a useful way: Caddy ran out of memory, and 25 users had a committed hold but no response. Retrying with the same key returned all of them.
- Latency from P1 could not be reused as a baseline, because the laptop was busier. A naive run before every safe run fixed that.
- Breaking the code on purpose, one line at a time, showed that the UNIQUE index hid a missing status check. Each safety layer now has its own test.

## Totals (fill at the end, for README and interviews)

- Total sessions:
- Total tokens / cost:
- Prompt changes that reduced rework:
