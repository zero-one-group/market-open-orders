# ADR 0001: Architecture for market-open order intake

- **Status:** Proposed (revision 2, after Staff Engineer review)
- **Date:** 2026-12-11
- **Scope:** architecture style, data store, order and money rules.
  Language, framework and load-test tool are left to ADR 0002.

## Context

From [BRIEF.md](../BRIEF.md): we need an order-intake service that survives a
09:00 market-open burst (10× normal order rate) and still meets:

- ≥ 99.9% of orders accepted or queued, p99 acknowledgement < 500 ms
- 0 duplicate orders from client retries
- 0 orders that overspend a user's buying power
- 0 acknowledged orders lost

Accepted orders are handed to a worker that sends them to a fake exchange,
retries failures, and parks orders it can't resolve.

It must be buildable by one person in one weekend, and explainable in an
interview.

**The riskiest part is money, not throughput.** Three moments can overspend a
user:

1. **Acceptance.** A double-tap or two parallel orders both reserve the same
   money.
2. **Unclear exchange result.** The exchange call times out. The order may or
   may not be live. If we release the money and the order fills, the user has
   spent it twice.
3. **Out-of-date updates.** A slow step writes an old status over a newer one
   (for example "failed" over "sent"), and moves money on the wrong basis.

### Changes in revision 2

A Staff Engineer review found two blocking problems and three conditions:

| Review finding | Change in this revision |
|---|---|
| Money released when exchange result is unknown; fills and fees undefined (BLOCK) | New `UNKNOWN` status that never releases money; money rules per status; fee included in the reservation; fills are all-or-nothing |
| No fencing on worker updates; cancel races dispatch (BLOCK) | Every status change is a compare-and-set; exactly one worker, enforced by the database; cancel only before dispatch |
| One shared connection pool; "queued" is not a real buffer | Separate worker pool, per-user rate limit, load test must include status polling |
| User ID header is not authentication | Local demo only; stated in README |
| Too much scope for a weekend | Buys only, one worker, no audit table, no queue position |

## Options considered

### Option 1: Modular monolith + PostgreSQL (database as the queue)

One deployable with modules `intake` (HTTP API), `dispatch` (worker loop) and
`exchange` (fake exchange behind an interface). PostgreSQL is both the source
of truth and the dispatch queue. Correctness rests on a unique constraint
(idempotency), a conditional update under a row lock (no overspending) and
compare-and-set status changes (no out-of-date updates).

**Effort:** about 10–12 hours with the scope cuts below.

### Option 2: API service + message broker + worker service

Intake writes the order and publishes an event; a separate worker consumes it.
The balance check still has to happen in the database, so the broker adds no
correctness. Avoiding "committed but never published" needs a transactional
outbox, which is Option 1's queue table plus a broker and a relay. Adds broker
outages, at-least-once redelivery and consumer rebalances during the burst.

**Effort:** about 20–28 hours.

### Option 3: In-memory store first, database written later

Reserve money and queue orders in memory, acknowledge, persist to PostgreSQL
afterwards. Very fast, but a crash between acknowledgement and the write loses
acknowledged orders, and buying power lives in two places that can drift.

**Effort:** about 14–18 hours, with reconciliation the part most likely to be
cut.

## Decision

**Option 1: modular monolith with PostgreSQL as both the source of truth and
the queue, with the rules below.**

### Scope for the weekend

- **Buy limit orders only.** No sells, so no holdings table.
- **Fills are all-or-nothing.** The fake exchange never partially fills.
- **One worker process.**
- No audit table and no queue position (see Rejected alternatives).

### Data model

```
accounts (user_id PK,
          cash_available, cash_reserved, cash_spent,
          updated_at)

orders   (id bigserial PK, user_id, idempotency_key, request_hash,
          symbol, qty, limit_price,
          reserved_amount,        -- qty × limit_price × (1 + buy_fee_rate)
          fill_price, fill_cost,  -- set on FILLED, fee included
          status, reject_reason,
          attempts, next_attempt_at, last_error,
          created_at, updated_at,
          UNIQUE (user_id, idempotency_key))
          INDEX (status, next_attempt_at)
```

`buy_fee_rate` is configuration (0.15% today). Status plus timestamps is the
history; there is no separate audit table.

### Order statuses and what happens to the money

| Status | Meaning | Set by | Money |
|---|---|---|---|
| `REJECTED` | Refused at intake (insufficient funds, invalid) | intake | Nothing was reserved |
| `ACCEPTED` | Stored and money reserved; waiting to be sent | intake | Reserved |
| `CANCELLED` | Cancelled by the user before it was sent | intake | Released |
| `DISPATCHING` | Worker is sending it now | worker | Still reserved |
| `SENT` | Exchange confirmed it has the order | worker | Still reserved |
| `UNKNOWN` | Send timed out or errored; exchange may have it | worker | **Still reserved** |
| `FILLED` | Exchange filled it | worker | `fill_cost` moves to spent; `reserved_amount − fill_cost` released |
| `EXCHANGE_REJECTED` | Exchange refused it | worker | Released |
| `FAILED` | Exchange confirmed it **does not** have the order, retries exhausted | worker | Released |

**Rule 1: money is released only when the exchange has confirmed it will
never fill the order** (`EXCHANGE_REJECTED`, `FAILED` after a "not found"
lookup) or when the order never reached the exchange (`REJECTED`,
`CANCELLED`). A timeout is never a failure; it is `UNKNOWN`.

**Rule 2: a status change and its money change happen in one transaction**,
so they can't disagree.

**Rule 3: every status change is a compare-and-set.**
`UPDATE orders SET status = :new, … WHERE id = :id AND status = :expected`.
If 0 rows change, someone else moved the order first: re-read it and do not
touch money.

### Acceptance (intake)

One transaction per submission:

1. `INSERT … ON CONFLICT (user_id, idempotency_key) DO NOTHING`. If the row
   exists, return its stored result (422 if `request_hash` differs: same key,
   different order).
2. Reserve: `UPDATE accounts SET cash_available = cash_available - :amt,
   cash_reserved = cash_reserved + :amt
   WHERE user_id = :u AND cash_available >= :amt`, where `:amt` includes the
   fee. The row lock plus PostgreSQL re-checking the `WHERE` after the lock
   means a second concurrent order sees the reduced balance. 0 rows → reject.
3. Set `ACCEPTED` or `REJECTED` (stored, so a retry gets the same answer).
   Commit, then respond. "Accepted" means "on disk".

**Cancel** is allowed only from `ACCEPTED`, as a compare-and-set that releases
the money in the same transaction. Any later status returns 409; cancelling at
the exchange is out of scope.

### Dispatch (worker)

- **Exactly one worker.** At startup the worker takes a PostgreSQL advisory
  lock on a dedicated connection and exits if it can't. If that connection
  drops, the worker stops. Rule 3 still guards every update, so even an
  accidental second worker can't overwrite a newer status.
- **Send:** pick the oldest `ACCEPTED` orders due for an attempt, set
  `DISPATCHING`, commit, then call the exchange with the order `id` as the
  client order ID. No database locks are held during the network call.
- **Result:** confirmed → `SENT`; rejected → `EXCHANGE_REJECTED` (release);
  timeout or error → `UNKNOWN` (keep money).
- **Resolve `UNKNOWN`:** look the order up at the exchange by ID.
  Found → `SENT` / `FILLED` / `EXCHANGE_REJECTED` as reported.
  Not found → back to `ACCEPTED` for another attempt; after N attempts,
  `FAILED` (release). Lookup itself fails → stay `UNKNOWN` and retry later.
- **On restart:** any order left in `DISPATCHING` is treated as `UNKNOWN` and
  resolved by lookup, never blindly resent.
- **Fills:** `SENT` → `FILLED` moves `fill_cost` from reserved to spent and
  releases the rest, in one transaction.
- **Holding area:** `FAILED`, plus `UNKNOWN` orders older than a threshold,
  shown by one query for the on-call engineer.
- A rate limiter sends to the exchange at a steady rate (BRIEF assumption 6).

### Load and fairness

- **Separate small connection pool for the worker**, so dispatch can't starve
  intake (or the reverse).
- **Per-user rate limit** on submit and status endpoints (in memory, since
  there is one process). Over the limit → 429 with `Retry-After`.
- **Shed load explicitly:** if the intake pool can't serve a request within a
  short wait, return 503 with `Retry-After`. Retries are safe because of
  idempotency. Shed requests count against the 99.9% target.
- **The load test must include** repeated status checks ("did it go
  through?") and a few aggressive clients, not only clean submits.

### Correctness checks the build must include

- Parallel submits with the same key → exactly one order.
- Parallel orders exceeding the balance → never overspent.
- Exchange timeout → money stays reserved until the lookup resolves it.
- Worker killed mid-send → no double placement, no lost order.
- Cancel racing dispatch → one wins, money moves once.
- An invariant query run after every test and the load test:
  `cash_reserved` per account equals the sum of `reserved_amount` over its
  orders in `ACCEPTED`, `DISPATCHING`, `SENT` and `UNKNOWN`, and
  `cash_available + cash_reserved + cash_spent` equals the starting balance.

### Security

The user ID comes from a request header. That is not authentication: anyone
can trade as anyone. **This is a local demo only, never exposed publicly.**
The README says so on its first screen and describes replacing the header with
a signed token as the first production step.

## Rejected alternatives

What we chose not to build, and why, in plain terms:

- **A message broker (such as Kafka).** It doesn't make orders more correct:
  the balance check still has to happen in the database. It adds a second
  system that can fail during the burst, and would eat the time meant for
  testing. The code keeps a clean seam so a broker can be added later if
  sending to the exchange, not taking orders, becomes the bottleneck.
- **Keeping orders in memory first and saving them later.** Faster, but a
  crash could lose orders we already told the user were accepted. For a
  trading app that's unacceptable.
- **Splitting into several services.** One person, one weekend, one
  database: separate services would add network failures without adding
  anything to show.
- **Releasing money when the exchange call fails.** A failed call doesn't
  mean the exchange didn't get the order. Releasing early could let a user
  spend the same money twice, so unclear results wait until we check.
- **Several workers sending in parallel.** More throughput than a demo needs,
  and more ways for two workers to collide. One worker, enforced by the
  database, is simpler to prove correct.
- **Sell orders, partial fills, an audit table and a "position in queue"
  number.** Each is small, but together they double the edge cases. The queue
  position would also be inaccurate exactly when users look at it.
- **Real login.** Out of scope for a weekend demo. The demo is never made
  public, and the README says so.

## Consequences

**Positive**

- The money rules fit in one table and are backed by tests and an invariant
  query, so correctness can be shown, not just claimed.
- One process and one database to run; the load test exercises the real
  system.
- A clear interview story: the riskiest part is money, here is how each way
  of overspending is closed, and here is where the design stops scaling.

**Negative / accepted risks**

- **One PostgreSQL instance is the throughput ceiling.** The load test will
  find it; we document it rather than design around it now.
- **The connection pool is still the likely first bottleneck** at the burst.
  Shed requests (503) and rate-limited requests (429) can make us miss the
  99.9% target; the results will say which.
- **Money can stay reserved for a while** when the exchange is unreachable
  (`UNKNOWN`). That's the safe choice; the user sees their order as pending.
- **The `UNKNOWN` lookup assumes the exchange's answer is final.** A real
  exchange might accept a delayed copy after saying "not found". We control
  the fake exchange, so this needs to be confirmed with someone who knows the
  real exchange connection.
- **Doesn't show a message broker**, which the job post lists as a plus.
  Covered in the README's "what I'd do next".
- **No sells, no partial fills, single node.** Deliberate weekend limits.

**Follow-ups**

- ADR 0002: language/runtime, framework, load-test tool, metrics.
- Confirm BRIEF assumptions 2 (traffic numbers), 3 (queuing acceptable),
  6 (exchange rate limits) and 8 (exchange lookup is final).
