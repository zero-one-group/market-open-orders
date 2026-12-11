# Load test results

One run of `load/market-open.js` against `npm run up`, on 2026-12-12.

| | |
|---|---|
| Commit | 0c37871 |
| Machine | Apple M4, 10 cores, 24 GB, Docker 28.0.1, Node 24.19.0 |
| Settings | defaults from `.env.example`, `LOG_LEVEL=warn`, k6 defaults (`RATE=400`, `HOLD=30s`, `USERS=2000`) |
| Setup | API, worker and PostgreSQL 19 on the same laptop; k6 in Docker |

## Verdict

- **Intake holds the BRIEF target.** p99 to acknowledge an order was
  92 ms at 400 orders/s, against a 500 ms target. No 5xx, and no
  double-tap created a second order.
- **Dispatch is the bottleneck.** The worker reached the exchange at about
  20 orders/s, so the last order of a 40-second burst was sent about
  10 minutes after the burst ended. Real users would see their order
  sit in ACCEPTED for minutes after 09:00.
- **The books balanced afterwards**, and nothing ended in FAILED or the
  holding area, even with the fake exchange dropping requests and replies.

## Intake (k6)

| Threshold | Result | |
|---|---|---|
| `http_req_duration{scenario:market_open}` p(99) < 500 ms | 92.13 ms | pass |
| `checks{scenario:market_open}` > 99.9% | 99.93% | pass |
| `server_5xx` == 0 | 0 | pass |
| `replay_mismatch` == 0 | 0 | pass |

`POST /orders` latency in the market_open scenario: avg 7.53 ms,
median 3.92 ms, p95 16.82 ms, p99 92.13 ms, max 213.51 ms.

Requests served by the API, from `/metrics` after the run:

| Route | Status | Count |
|---|---|---|
| POST /orders | 201 | 14,829 (12,772 accepted, 1,368 rejected for funds, 689 replays) |
| POST /orders | 429 | 10 |
| POST /orders/:id/cancel | 200 / 409 | 387 / 54 |
| GET /orders/:id | 200 / 404 | 3,950 / 419 |
| GET /orders/:id | 429 | 577,108 |

The 10 orders that got 429 instead of 201 all belong to user 0. The
`aggressive` scenario hammers that user with no pause, so the rate limiter
keeps its bucket empty, and `market_open` picks it now and then. That is
the limiter working, not a failure. The 577,108 other 429s are the
aggressive clients themselves, answered in well under a millisecond each.
They show up as k6's 96% `http_req_failed`, which this test expects.

## Dispatch (queue drain)

Orders by status, sampled from `orders_by_status` (the burst ran
04:44:41 to 04:45:22):

| Time | ACCEPTED | SENT | FILLED |
|---|---|---|---|
| 04:45:38 | 11,235 | 66 | 1,069 |
| 04:46:57 | 9,696 | 55 | 2,584 |
| 04:48:57 | 7,356 | 51 | 4,873 |
| 04:50:58 | 4,971 | 59 | 7,163 |
| 04:52:58 | 2,626 | 72 | 9,474 |
| 04:54:59 | 291 | 80 | 11,776 |
| 04:55:29 | 0 | 0 | 12,142 |

Final state: 12,142 FILLED, 244 EXCHANGE_REJECTED, 387 CANCELLED,
1,368 REJECTED. These include one FILLED order from an earlier manual
run on the same database. `npm run check:books` printed `books balance`, and
`/ops/holding-area?unknownOlderThanSeconds=0` was empty.

**Why 20/s.** `Dispatcher.tick()` runs sends, UNKNOWN lookups and fill
checks one after another in one loop, and each exchange call waits for
its 20 ms reply. An order costs one send plus a fill check every 500 ms
until it fills about 2 s later, so a few lookups. That adds up to
roughly 50 ms of exchange time per order. The token bucket (200/s) is
never the limit.

**Fix.** Send and check in parallel, up to a fixed number of calls in
flight, keeping one row lock per order so the money rules don't change.
This is the first item in the README's "What I'd do next".

## Reproduce

```sh
LOG_LEVEL=warn npm run up     # terminal 1
npm run load                  # terminal 2
npm run check:books           # once no order is ACCEPTED, DISPATCHING, UNKNOWN or SENT
```
