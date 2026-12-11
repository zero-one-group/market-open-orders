# BRIEF: Market-open order intake

A weekend portfolio project for the Backend Engineer – Bibit role at Stockbit.
This page describes the problem. The architecture is in
[ADR 0001](ADR/0001-architecture.md); languages and tools are not chosen yet.

## Problem statement

Indonesia's stock exchange opens at 09:00 WIB. In the first minutes, order,
quote and login traffic spikes far above normal. On 7 Nov 2025 Stockbit's app
failed at the open and recovered by 09:25 WIB; press coverage described it as a
repeat problem, and users said they missed the moment to trade.
([Kompas](https://money.kompas.com/read/2025/11/07/115214026/stockbit-minta-maaf-aplikasinya-error-di-jam-pembukaan-bursa-layanan-kembali),
[Bloomberg Technoz](https://www.bloombergtechnoz.com/detail-news/89635/aplikasi-error-berulang-stockbit-minta-maaf))

We will build a small order-intake service that keeps accepting orders, correctly,
during a market-open burst.

**Business metric it moves:** orders successfully placed in the first 15 minutes
after the open. Every failed order is lost commission (0.15% buy / 0.25% sell),
and repeated outages are a reputation and regulatory risk.

## The user

A retail investor in Jakarta on their phone at 09:00, trying to buy before the
price moves. On a slow network, they tap "Buy" and may tap again if
nothing happens. They need to know quickly whether the order went through,
and they must never be charged twice or spend the same money twice.

Secondary user: the on-call engineer, who needs to see what happened during
the spike.

## Success metric

Measured with a repeatable load test that replays a market-open burst at
**10× normal order rate** (normal rate is an assumption, see below):

| Metric | Target |
|---|---|
| Orders accepted or explicitly queued (not errored) | ≥ 99.9% |
| Time to acknowledge an order, p99 | < 500 ms |
| Duplicate orders from client retries | 0 |
| Orders that overspend a user's buying power | 0 |
| Orders lost after being acknowledged | 0 |

Each result is shown before and after the design changes, in the README.

## In scope (one weekend)

- Submit a **buy limit order** (stock code, quantity, price) and get an
  immediate acknowledgement: accepted (queued for sending) or rejected with a
  reason.
- Safe retries: the same order submitted twice is placed once.
- Reserve buying power, including the buy fee, when the order is accepted.
  Release it only when the order is rejected, cancelled, or the exchange
  confirms it will never fill. A timeout keeps the money reserved until the
  exchange is checked.
- Cancel an order before it is sent to the exchange.
- Hand accepted orders to a single worker that sends them to a **fake
  exchange** (all-or-nothing fills, delays, failures and timeouts).
- Retry failed sends; orders that can't be resolved go to a holding area for
  review.
- Order status lookup.
- A per-user rate limit on submitting and checking status.
- Tests that prove the money rules under concurrency, plus a consistency
  check on every account after each test run.
- A load test that simulates the 09:00 burst, including users repeatedly
  checking order status, plus basic metrics (latency, error rate, number of
  orders waiting to be sent).
- README with a diagram, results and "what I'd do next".

## Out of scope

- UI, mobile app, login and real authentication (a user ID header is enough,
  so the demo runs locally only and is never made public).
- Sell orders, market orders, partial fills, cancelling at the exchange.
- A "position in queue" number shown to the user.
- More than one worker; a separate audit log.
- Real market data, real exchange connectivity, order matching.
- Fee calculation beyond reserving the buy fee; taxes, settlement,
  trading-limit lending (margin).
- Multiple regions, autoscaling, production deployment.
- Mutual funds (Bibit), bonds, crypto.

## Assumptions we still need to verify

1. **Where the Nov 2025 outage actually broke.** Order path, market data,
   login, or a third party? This project assumes the order path matters.
   *(Ask an insider; no public root cause.)*
2. **What "normal" and "peak" traffic are.** 10× is a guess. Need rough
   orders/second at 09:00 vs. midday.
3. **Is queuing acceptable to users and regulators?** We assume telling the
   user "accepted, waiting to be sent" is better than an error, and that queued orders
   can be sent a few seconds late without breaking exchange rules.
4. **How buying power works.** We assume it is reserved per order and
   released on reject. Real rules (trading limit, per-stock haircuts) are
   more complex and not public.
5. **What "acknowledged" promises.** We assume an acknowledged order must
   never be lost, even if a component crashes.
6. **Exchange-side limits.** We assume the exchange accepts a steady rate and
   that our job is to absorb the burst, not to send faster.
7. **That this is the bottleneck the team cares about.** It's inferred from
   news and job postings, not confirmed by anyone at Stockbit.
8. **The exchange's "not found" answer is final.** After a timeout we look
   the order up by ID; if the exchange says it doesn't have it, we release the
   money. A real exchange might still accept a delayed copy afterwards.
