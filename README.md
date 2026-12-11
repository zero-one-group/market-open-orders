# market-open-orders

An order-intake service that keeps taking stock orders, correctly, through
the 09:00 WIB market-open burst. It is a weekend portfolio project for the
Backend Engineer – Bibit role at Stockbit.

- **Problem and scope:** [BRIEF.md](BRIEF.md)
- **Architecture and money rules:** [ADR 0001](ADR/0001-architecture.md)
- **Language and tools:** [ADR 0002](ADR/0002-language-and-tools.md)
- **Operating it:** [RUNBOOK.md](RUNBOOK.md)

## The idea in one paragraph

At the open, the slow part is the exchange, not us. So the API does the
smallest correct thing and answers in milliseconds: it stores the order and
reserves the user's money (price × quantity + 0.15% fee) in **one
PostgreSQL transaction**, then returns `ACCEPTED`. A single dispatch worker
sends accepted orders to the exchange at a rate it can take. It never
releases money on a timeout: an order whose reply was lost becomes
`UNKNOWN`, keeps its money held, and is resolved by asking the exchange.
Retries carry an idempotency key, so a double-tap or a client retry never
places two orders.

## Architecture

```mermaid
flowchart LR
    App[Mobile app] -->|POST /orders<br/>idempotency-key| API
    subgraph Monolith [Node.js modular monolith]
        API[API<br/>Fastify, any number of copies]
        W[Dispatch worker<br/>exactly one, advisory lock]
    end
    API -->|1 transaction:<br/>insert order + reserve money| PG[(PostgreSQL)]
    W -->|claim ACCEPTED<br/>FOR UPDATE SKIP LOCKED| PG
    W -->|send / lookup<br/>rate-limited| EX[Exchange<br/>simulated]
    API -.->|/metrics, traces, JSON logs| OBS[Prometheus / OTLP / logs]
    W -.-> OBS
```

| Money rule (ADR 0001) | Where it is enforced |
|---|---|
| Release money only when the order can never fill | `src/dispatch/dispatcher.ts`: a timeout leads to `UNKNOWN`, and money stays held |
| Status change and money change in one transaction | `withTransaction` around every pair |
| Every status change is a compare-and-set | `UPDATE … WHERE id = $1 AND status = $expected` |
| No overspending under concurrency | Conditional `UPDATE accounts … WHERE cash_available >= $amount` |

## Quick start

Needs Node.js 24+ and Docker.

```bash
npm ci
```

```bash
npm run up
```

`npm run up` starts PostgreSQL, applies migrations, and runs the API (port
3000) and the dispatch worker. Ctrl-C stops everything. Settings are listed
in [.env.example](.env.example).

```bash
curl -s -XPOST localhost:3000/accounts -H 'content-type: application/json' \
  -d '{"userId":"ayu","startingCash":1000000}'
```

```bash
curl -s -XPOST localhost:3000/orders -H 'content-type: application/json' \
  -H 'x-user-id: ayu' -H 'idempotency-key: tap-1' \
  -d '{"symbol":"BBRI","qty":100,"limitPrice":4000}'
```

```bash
curl -s localhost:3000/orders/1 -H 'x-user-id: ayu'
```

A few seconds later the order is `FILLED`, with `fillPrice` and `fillCost`
set. The unused part of the reservation is already back in the account.

| Endpoint | Purpose |
|---|---|
| `POST /accounts` | Open a demo account with starting cash |
| `POST /orders` | Buy limit order; needs `x-user-id` and `idempotency-key` |
| `GET /orders/:id` | Order status |
| `POST /orders/:id/cancel` | Cancel before it is sent; releases the money |
| `GET /healthz`, `/readyz` | Liveness and readiness |
| `GET /metrics` | Prometheus metrics |
| `GET /ops/holding-area` | Orders that need a person |

## Testing

There are 99 tests in 24 files, all run against a real PostgreSQL
(`npm test`). CI runs them on every PR along with lint, typecheck and a
dependency security scan.

- **Happy paths** for each slice: accept, reject, idempotency, status,
  cancel, dispatch, UNKNOWN resolution, fills and restart recovery.
- **Chaos test:** 100 orders and cancels through an exchange that refuses,
  loses requests, loses replies and times out lookups. Afterwards the books
  must balance: available + reserved + spent = starting cash, and reserved
  equals what open orders hold.
- **Break-it pass**, written as a separate test engineer, without touching
  application code. It produced 16 failing tests that found 7 real bugs, each
  fixed in its own commit:
  - an unknown `side: "SELL"` field was silently dropped, so the order was
    placed as a buy
  - `"100"`, `true` and `[100]` were converted to numbers, and `null` cash
    became Rp0
  - a database outage returned a 500 that leaked the host and port
  - an unreachable database hung requests forever
  - a locked account row hung requests forever
  - a connection killed mid-transaction crashed the process
  - an idle connection dropped by the database crashed the process

  Real output: [docs/test-results.txt](docs/test-results.txt).

## Load test

`load/market-open.js` (k6) models 09:00 with three kinds of traffic:

- orders ramping to 400/s, where 5% double-tap and 3% cancel
- 50 users polling their order status
- aggressive clients looping on one user id

It fails if p99 acknowledgement time is over 500 ms (the BRIEF target),
if any 5xx appears, or if a double-tap creates a second order. Run it with
`npm run up` in one terminal and `npm run load` in another, then
`npm run check:books`.

**Results** (one run on an Apple M4 laptop; details in
[docs/load-test-results.md](docs/load-test-results.md)):

- At 400 orders/s, p99 to acknowledge an order was 92 ms, against a
  500 ms target. There were no 5xx and no duplicate orders from
  double-taps.
- The worker reached the exchange at only about 20 orders/s, so the
  backlog from a 40-second burst took 10 minutes to drain. Intake is
  fine; dispatch is the bottleneck. See item 1 below.
- Afterwards the books balanced, and no order was stuck or FAILED.

## Production readiness

- JSON logs with a request ID on every line, echoed in `x-request-id`.
- OpenTelemetry traces for API → database and worker → exchange, joined
  to logs by `trace_id`. Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- `/healthz` (no database call) and `/readyz` (database, schema, draining).
- Graceful shutdown that fails readiness first, then drains.
- A per-user rate limit (429 with `Retry-After`) and database timeouts, so
  the service fails fast with 503 instead of hanging.
- A holding area and a books check for the on-call engineer
  ([RUNBOOK.md](RUNBOOK.md)).

## What I'd do next

1. **Send to the exchange concurrently.** The worker sends one order at a
   time and checks fills in the same loop, so the load test measured only
   about 20 orders/s. Send and check a bounded batch in parallel and keep
   the token bucket as the limit.
2. **Sell orders.** Reserve shares instead of cash, with the same three
   rules.
3. **Audit trail.** An append-only `order_events` table written in the same
   transaction as each status change, for regulators and for debugging.
4. **Real authentication.** Today `x-user-id` is trusted. Put the API
   behind the gateway's auth, and put `/metrics` and `/ops/*` on an internal
   port.
5. **Carry trace context through the database**, so one trace covers
   submit → dispatch → fill.
6. **A shared rate limiter** (for example Redis), once there is more than
   one API instance.
7. **A partition plan for `orders`** by day, before the table gets big.

## Repository rules

Small commits, one logical change each, written as Conventional Commits.
Each commit body says why. Tests run before every commit. See
[CLAUDE.md](CLAUDE.md).
