# AI Workflow Log

After each phase, fill one row. The token and cost numbers come from `/cost` in Claude Code at the end of the session.

| Phase | Date | Sessions | Tokens (in / out) | Cost | Plan changes I made | Bugs I caught in review | Done-when passed? |
|---|---|---|---|---|---|---|---|
| P1 | 2026-12-12 | 1 | 197k in (+ 3.03M cache reads) / 90k out | subscription | Flyway exec-form commands, checked inside the databases. k6 SharedArray and expired-token stop. Exit code 2 for a failed check. 201s cross-checked against DB rows. Measure only on a clean commit | | Yes |
| P2 | | | | | | | |
| P3 | | | | | | | |
| P4 | | | | | | | |
| P5 | | | | | | | |
| P6 | | | | | | | |

## Notes per phase

<!-- What surprised you, what you'd explain in an interview, prompt changes that helped -->

### P1
- Sonnet for the repo setup, Opus for planning and implementation. Token numbers come from the session transcript and include the repo setup.

## Totals (fill at the end, for README and interviews)

- Total sessions:
- Total tokens / cost:
- Prompt changes that reduced rework:
