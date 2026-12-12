// The same profile as naive-oversell.js, against the safe endpoint: every VU sends ONE request for ONE seat,
// all at the same moment, each as a different user. seat = (VU - 1) % SEATS.
// naive-oversell.js is kept as it was, because docs/results-naive.md was measured with it.
//
//   docker compose run --rm -e VUS=200 k6 run /load/holds-contention.js
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';

const VUS = Number(__ENV.VUS || 200);
const SEATS = Number(__ENV.SEATS || 100);
const EVENT_ID = Number(__ENV.EVENT_ID || 1);
const START_DELAY_MS = Number(__ENV.START_DELAY_MS || 5000);
const BASE_URL = __ENV.BASE_URL || 'http://caddy';

// SharedArray keeps one copy in memory for all VUs, instead of one per VU.
const tokens = new SharedArray('tokens', () => JSON.parse(open('./.tokens.json')).tokens);
const meta = new SharedArray('meta', () => [{ expiresAt: JSON.parse(open('./.tokens.json')).expiresAt }]);

const created = new Counter('held_201');
const conflict = new Counter('conflict_409');
const serverError = new Counter('server_error_5xx');
const noResponse = new Counter('no_response');
const other = new Counter('other_status');
const late = new Counter('late_start');
const duration = new Trend('hold_duration', true);

export const options = {
  scenarios: {
    rush: { executor: 'per-vu-iterations', vus: VUS, iterations: 1, maxDuration: '3m' },
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};

const holdUrl = `${BASE_URL}/events/${EVENT_ID}/holds`;
const headers = (token, key) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
  'Idempotency-Key': key,
});

export function setup() {
  const RESEED = 'Reseed with: npm run seed -- --db main --reset';
  if (tokens.length < VUS) throw new Error(`${VUS} VUs need ${VUS} tokens, but the file has ${tokens.length}. ${RESEED}`);
  if (Date.parse(meta[0].expiresAt) < Date.now() + 5 * 60 * 1000) {
    throw new Error(`Tokens expired (or expire within 5 minutes). ${RESEED}`);
  }

  // An empty seat list holds nothing: 400 means the token was accepted and the route exists.
  const probe = http.post(holdUrl, JSON.stringify({ seatIds: [] }), { headers: headers(tokens[0], 'k6-setup-probe') });
  if (probe.status === 401) throw new Error(`The API rejected the seeded token. Was SESSION_SECRET changed? ${RESEED}`);
  if (probe.status !== 400) throw new Error(`Unexpected answer from the API: ${probe.status} ${probe.body}`);

  const res = http.get(`${BASE_URL}/events/${EVENT_ID}/seats`);
  if (res.status !== 200) throw new Error(`Could not load the seat map (${res.status}). ${RESEED}`);
  const seats = res.json('seats').slice(0, SEATS);
  if (seats.length < SEATS) throw new Error(`The event has only ${seats.length} seats, but SEATS=${SEATS}`);
  if (seats.some((s) => s.status !== 'AVAILABLE')) throw new Error(`Some seats are already taken. ${RESEED}`);

  return { seatIds: seats.map((s) => s.id), startAt: Date.now() + START_DELAY_MS };
}

export default function (data) {
  const vu = exec.vu.idInTest;
  const wait = data.startAt - Date.now();
  if (wait > 0) sleep(wait / 1000);
  else late.add(1);

  const seatId = data.seatIds[(vu - 1) % data.seatIds.length];
  const res = http.post(holdUrl, JSON.stringify({ seatIds: [seatId] }), {
    headers: headers(tokens[vu - 1], `k6-${data.startAt}-${vu}`),
    timeout: '60s',
  });
  duration.add(res.timings.duration);

  if (res.status === 201) created.add(1);
  else if (res.status === 409) conflict.add(1);
  else {
    if (res.status === 0) noResponse.add(1);
    else if (res.status >= 500) serverError.add(1);
    else other.add(1);
    // Such a request may still have committed. VU n is user n, so its booking can be looked up in MySQL.
    console.warn(`unexpected status=${res.status} user=${vu} seat=${seatId}`);
  }
}

export function handleSummary(data) {
  const count = (name) => (data.metrics[name] ? data.metrics[name].values.count : 0);
  const d = data.metrics.hold_duration ? data.metrics.hold_duration.values : null;
  const ms = (v) => `${Math.round(v)} ms`;
  const lines = [
    '',
    `vus=${VUS} seats=${SEATS} users_per_seat=${VUS / SEATS}`,
    `201 held:        ${count('held_201')}`,
    `409 conflict:    ${count('conflict_409')}`,
    `5xx error:       ${count('server_error_5xx')}`,
    `no response:     ${count('no_response')}`,
    `other status:    ${count('other_status')}`,
    `late start:      ${count('late_start')}`,
    d
      ? `latency:         p50=${ms(d.med)} p95=${ms(d['p(95)'])} p99=${ms(d['p(99)'])} max=${ms(d.max)}`
      : 'latency:         no hold requests sent',
    '',
  ];
  return { stdout: lines.join('\n') };
}
