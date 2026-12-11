# Runbook: market-open order intake

For whoever is on call at 08:45–09:15 WIB, when the market opens. Background:
[BRIEF.md](BRIEF.md) explains the problem, [ADR 0001](ADR/0001-architecture.md)
the design and the money rules.

**The one rule that matters during an incident:** money is released only
when we know the order can never fill. A timeout is not that. Never give
money back for an UNKNOWN order by hand until the exchange confirms it
doesn't have the order (see [Resolve an order by hand](#resolve-an-order-by-hand)).

## What runs

| Process | Command | What it does | Scale |
|---|---|---|---|
| API | `npm start` | Accepts, shows and cancels orders; reserves money | Any number of copies |
| Dispatch worker | `npm run worker` | Sends ACCEPTED orders to the exchange; resolves UNKNOWN; settles fills | **Exactly one.** A second copy exits with `WorkerAlreadyRunning` |
| PostgreSQL | `npm run db:up` | Orders and balances; the only shared state | One primary |

`npm run up` starts all three locally. Settings: [.env.example](.env.example)
(every variable, with its default).

### Order lifecycle

```
ACCEPTED ─► DISPATCHING ─► SENT ─► FILLED            (cost → spent, rest released)
   │             │           └───► EXCHANGE_REJECTED (released)
   │             └─► UNKNOWN ─► lookup ─► SENT / EXCHANGE_REJECTED
   │                                  └─► not found: back to ACCEPTED (resend),
   │                                      or FAILED after max attempts (released)
   └─► CANCELLED (released; only before dispatch)
REJECTED: refused at intake (e.g. insufficient_funds); nothing was reserved
```

Money is **held** in ACCEPTED, DISPATCHING, SENT and UNKNOWN.

## Deploy

1. `npm run db:migrate`. Check first that the new migrations work with the
   version still serving. For example, 0003 adds a NOT NULL column the
   previous version doesn't write, so it needs the API stopped, or a
   two-step change with a default.
2. Restart the worker (stop old, then start new). On start it turns orders
   left in DISPATCHING into UNKNOWN and resolves them by lookup, so a crash
   or restart mid-send never sends an order twice.
3. Roll the API. Each instance fails `/readyz` until its migrations are
   applied, and starts failing `/readyz` on SIGTERM. Behind a load balancer,
   set `SHUTDOWN_DELAY_MS=5000` so traffic moves away before the port closes.

**Don't deploy between 08:30 and 09:30 WIB.**

## Signals

| Endpoint | Meaning | Use for |
|---|---|---|
| `GET /healthz` | Process is up. No database call | Liveness: restart if it fails |
| `GET /readyz` | Database reachable, schema current, not shutting down | Readiness: route traffic only when 200 |
| `GET /metrics` | Prometheus metrics | Dashboards and alerts |
| `GET /ops/holding-area` | Orders that need a person | Daily check; incidents |

`/metrics` and `/ops/*` have **no authentication**. They must only be
reachable from the internal network, never through the public gateway.

### Metrics and suggested alerts

| Metric | Healthy | Alert when | Likely cause |
|---|---|---|---|
| `http_request_duration_seconds{route="/orders",method="POST"}` | p99 < 500 ms (BRIEF target) | p99 > 500 ms for 2 min | Database slow or row-lock contention |
| `http_request_duration_seconds_count{status_code="503"}` | ~0 | Rate > 1% | Database unavailable (see below) |
| `orders_by_status{status="ACCEPTED"}` | Spikes at 09:00, drains in seconds | Grows for 1 min | Worker down, or send rate too low |
| `orders_by_status{status="UNKNOWN"}` | 0–few | > 0 for 5 min | Exchange slow or unreachable |
| `orders_by_status{status="FAILED"}` | Flat | Any increase | Orders never reached the exchange |
| `orders_submitted_total{outcome="key_reused"}` | ~0 | Sudden rise | Client bug reusing idempotency keys |
| `http_request_duration_seconds_count{status_code="429"}` | Low | Sudden rise | A client retrying in a loop, or the limit is too tight |

### Logs and traces

Logs are one JSON object per line. Every line from a request has
`requestId`, which is also returned to the client in the `x-request-id`
header. A user or support ticket can quote it. When tracing is on
(`OTEL_EXPORTER_OTLP_ENDPOINT`), lines also carry `trace_id`, which joins
the log to its trace. The trace shows API, database and exchange time
separately.

```bash
# Everything about one request
grep '"requestId":"<id>"' api.log
# Worker errors
grep '"level":"error"' worker.log
```

## Database shell

```bash
docker compose exec db psql -U app -d orders
```

## Incidents

### Database down or slow

**Symptoms:** POST /orders returns `503` with `Retry-After: 1`, and
`/readyz` returns `database_unavailable`. Logs show `database unavailable`.

The API fails fast by design: a 1 s connect timeout, a 1 s lock timeout and
a 2 s statement timeout. No money moves on a failed request, because each
order is one transaction. Clients may retry with the **same**
idempotency key. They get the original result, never a second order.

1. Check the database: is it up, are connections exhausted
   (`SELECT count(*) FROM pg_stat_activity`), are there long locks?
2. Long-running transaction holding account rows:
   `SELECT pid, now() - xact_start AS age, state, query FROM pg_stat_activity WHERE state <> 'idle' ORDER BY age DESC;`
3. After recovery, run `npm run check:books` (it should print `books balance`).

### Orders not being sent (ACCEPTED keeps growing)

1. Is the worker running? Look for `dispatch worker started` and no
   `dispatch worker stopping` in its log.
2. Who holds the single-worker lock?
   `SELECT pid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = 7001;`
   If a dead host's session still holds it, end that session
   (`SELECT pg_terminate_backend(<pid>)`) and start the worker again.
3. Worker alive but slow: raise `DISPATCH_SENDS_PER_SECOND`, but only up to
   the rate the exchange allows.

Users can still cancel ACCEPTED orders meanwhile, and their money is released.

### Exchange slow or not answering (UNKNOWN grows)

This is the case the design is for. Orders whose send timed out go to
UNKNOWN **with their money still held**. The worker looks each one up again
every `lookupDelayMs` (500 ms):

- the exchange has it: SENT
- the exchange says rejected: EXCHANGE_REJECTED, money released
- not found: sent again with the same order ID (the exchange ignores
  repeats), and after 5 sends, FAILED with the money released

Do not release UNKNOWN money by hand. If the exchange is down for long,
users see "status unknown" and cannot reuse that money. That is the
intended trade-off: a delay is better than buying with the same money twice.

### Order in the holding area

`GET /ops/holding-area?unknownOlderThanSeconds=60` lists:

- **FAILED**: never reached the exchange after every retry. Money already
  released. Tell the user, nothing else to do.
- **UNKNOWN for longer than the threshold**: the exchange can't confirm
  either way. Money held. Confirm with the exchange (operations desk), then
  resolve it by hand.
- **SENT with `lastError`**: the last fill check failed, either a lookup
  timeout or the exchange no longer finding an order it accepted. Money
  held. If the error is "not found", escalate to the exchange; never
  release it. A timeout clears on the next successful check.

### Resolve an order by hand

Only after the exchange confirms the order's fate in writing, and with a
ticket number. Each change is one transaction with a compare-and-set, the
same as the worker does (ADR 0001, Rules 2 and 3).

**Exchange confirms it never received the order.** Fail it and release
the money:

```sql
BEGIN;
UPDATE orders
   SET status = 'FAILED', reject_reason = 'manual: not at exchange, TICKET-123', updated_at = now()
 WHERE id = 12345 AND status = 'UNKNOWN'
RETURNING user_id, reserved_amount;
-- Exactly 1 row? Then, with those values:
UPDATE accounts
   SET cash_available = cash_available + <reserved_amount>,
       cash_reserved  = cash_reserved  - <reserved_amount>,
       updated_at     = now()
 WHERE user_id = '<user_id>';
COMMIT;   -- 0 rows from the first UPDATE: ROLLBACK, the worker got there first
```

**Exchange confirms it has the order.** Mark it SENT. The worker then
picks up the fill or rejection as normal:

```sql
UPDATE orders SET status = 'SENT', updated_at = now(), next_attempt_at = now()
 WHERE id = 12345 AND status = 'UNKNOWN';
```

Then run `npm run check:books`.

### Books don't balance

`npm run check:books` exits 1 and prints each account with the problem:

- `money_not_conserved`: available + reserved + spent ≠ starting cash. The
  database CHECK constraint should make this impossible, so suspect a
  manual edit.
- `reserved_mismatch`: the account's reserved money ≠ the sum held by its
  open orders. Suspect a status change made without its money change (a
  by-hand edit that skipped half of the SQL above).

Treat it as a severity-1 incident. Stop the worker so nothing else moves,
find the order with `SELECT id, status, reserved_amount, updated_at FROM orders WHERE user_id = '<user>' ORDER BY updated_at DESC;`,
fix it with one reviewed transaction, and re-run the check.

### "I pressed Buy twice"

Each submission carries an `idempotency-key`. The same key returns the
same order (`idempotent-replayed: true` header). A different key is a
different order. Check:

```sql
SELECT id, idempotency_key, status, created_at FROM orders
 WHERE user_id = '<user>' AND created_at > now() - interval '1 hour' ORDER BY id;
```

Two rows with different keys means the app sent two orders. That is a
client bug, not a server one. Cancel the extra one if it is still ACCEPTED.

### Users getting 429

The per-user limit defaults to 10 requests a second with bursts of 20
(`RATE_LIMIT_PER_SECOND`, `RATE_LIMIT_BURST`). It is kept in memory per API
instance, so with N instances behind a load balancer the real limit is up
to N times higher. A rise usually means one client polling in a loop. Find
it by `x-user-id` in the logs before raising the limit.

## Known limits (weekend scope)

- The exchange is simulated (`src/exchange/fake.ts`, inside the worker).
- `x-user-id` is trusted as sent. In production the API must sit behind an
  authenticating gateway that sets it.
- The rate limit is per instance, not global.
- There is no audit table. Status history is the `updated_at` plus logs.
