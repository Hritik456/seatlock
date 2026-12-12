#!/usr/bin/env bash
# The contention runs behind docs/results.md. Run it from the repo root, in Git Bash on Windows:
#   bash scripts/measure-holds.sh | tee results.log
# Before each safe run it also runs the naive endpoint, without its delay. The machine is never equally busy twice,
# so latency and 5xx counts are only comparable within one session.
# VUS_LIST="200 2000" and RUNS=3 are the defaults. ALLOW_DIRTY=1 is for trial runs only.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # otherwise Git Bash rewrites /load/... into a Windows path

if [ -n "$(git status --porcelain)" ] && [ "${ALLOW_DIRTY:-0}" != 1 ]; then
  echo "The working tree is not clean. Commit first, so that the results belong to one commit." >&2
  exit 1
fi

sql() { docker compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "$1" 2>/dev/null' _ "$1" | tr -d '\r'; }
hold_log() { docker compose logs --no-log-prefix api | grep '"message":"hold"' || true; }
caddy_errors() { docker compose logs --no-log-prefix caddy | grep '"logger":"http.log.error"' || true; }
# MySQL's own count of the first statement of every hold transaction.
user_locks() {
  sql "SELECT COALESCE(SUM(count_star), 0) FROM performance_schema.events_statements_summary_by_digest
        WHERE schema_name = 'seatlock' AND digest_text LIKE 'SELECT %id% FROM %users% WHERE %id% = ? FOR UPDATE'"
}

ENABLE_NAIVE=1 NAIVE_DELAY_MS=0 docker compose up -d --build >/dev/null 2>&1
k6_out=$(mktemp)
trap 'rm -f "$k6_out"' EXIT
echo "sha=$(git rev-parse HEAD) clean=$([ -z "$(git status --porcelain)" ] && echo yes || echo no)"
docker compose logs --no-log-prefix api | grep 'api listening' | tail -1
docker compose logs --no-log-prefix worker | grep 'worker started' | tail -1

for vus in ${VUS_LIST:-200 2000}; do
  for run in $(seq 1 "${RUNS:-3}"); do
    echo "##### control: naive, no delay, vus=$vus run=$run"
    npm run --silent seed -- --db naive --reset
    docker compose run --rm -e VUS="$vus" k6 run --quiet /load/naive-oversell.js 2>&1 | grep -vE 'Container |level=warning'
    npm run --silent check-invariants -- --db naive || true

    echo "##### safe: vus=$vus run=$run"
    npm run --silent seed -- --db main --reset
    log_before=$(hold_log | wc -l)
    caddy_before=$(caddy_errors | wc -l)
    locks_before=$(user_locks)

    docker compose run --rm -e VUS="$vus" k6 run --quiet /load/holds-contention.js >"$k6_out" 2>&1
    grep -vE 'Container |level=warning' "$k6_out"

    invariants=0
    npm run --silent check-invariants -- --db main || invariants=$?
    echo "exit=$invariants"
    echo "mysql: PENDING bookings=$(sql "SELECT COUNT(*) FROM seatlock.bookings WHERE status = 'PENDING'")" \
      "other bookings=$(sql "SELECT COUNT(*) FROM seatlock.bookings WHERE status <> 'PENDING'")"
    # A 5xx or a timeout may still have committed, so look up the booking of every such user.
    users=$(sed -nE 's/.*unexpected status=[0-9]+ user=([0-9]+).*/\1/p' "$k6_out" | paste -sd, -)
    if [ -n "$users" ]; then
      echo "requests without a 201 or 409: $(tr ',' '\n' <<<"$users" | wc -l)," \
        "bookings of those users in MySQL: $(sql "SELECT COUNT(*) FROM seatlock.bookings WHERE user_id IN ($users)")"
      echo "caddy errors:"
      caddy_errors | tail -n "+$((caddy_before + 1))" | grep -oE '"msg":"[^"]*"' | sed -E 's/[0-9.]+:[0-9]+/IP/g' | sort | uniq -c || true
    fi
    echo "redis: hold keys=$(docker compose exec -T redis redis-cli --scan --pattern 'hold:{event:1}:*' | wc -l)"
    echo "mysql: user locks taken=$(($(user_locks) - locks_before))"
    # The k6 setup sends one invalid request. It stops at validation and writes no log line.
    hold_log | tail -n "+$((log_before + 1))" | node -e '
      const rows = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse);
      const outcomes = {};
      for (const r of rows) {
        const key = `${r.status} ${r.outcome}${r.cause ? ` (${r.cause})` : ""}`;
        outcomes[key] = (outcomes[key] ?? 0) + 1;
      }
      console.log("api log:", JSON.stringify(outcomes));
      console.log(`of ${rows.length} hold requests, ${rows.filter((r) => r.tx_attempts > 0).length} reached MySQL`,
        `(${rows.reduce((n, r) => n + r.tx_attempts, 0)} transactions)`);'

    if [ "$(docker compose ps --status running --services | grep -cE '^(mysql|redis|api|worker|caddy)$')" != 5 ]; then
      echo "A container stopped during this run, so the run does not count:"
      docker compose ps -a --format '{{.Service}} {{.Status}}'
      exit 1
    fi
  done
done
