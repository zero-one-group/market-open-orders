# ADR 0002: Language and tools

- **Status:** Proposed
- **Date:** 2026-12-11
- **Depends on:** [ADR 0001](0001-architecture.md) (modular monolith +
  PostgreSQL, money rules)

## Context

ADR 0001 fixed the architecture: one codebase with `intake`, `dispatch` and
`exchange` modules, PostgreSQL as source of truth and queue, and correctness
built on hand-written SQL (conditional updates, `FOR UPDATE SKIP LOCKED`,
an advisory lock, compare-and-set status changes).

This project is a portfolio piece for the
[Backend Engineer – Bibit](https://careers.stockbit.com/jobs/6692228) role.
That posting asks for:

- Node.js with **TypeScript (mandatory)**; Golang familiarity is a plus
- Microservices, message queues (SQS, SNS, Kinesis, Kafka) as a plus
- AWS/GCP, Git/GitLab with CI/CD

We need a language and a small set of tools that:

1. Match what the role screens for.
2. Keep the SQL visible, because the SQL *is* the interesting part.
3. Make the concurrency tests and the load test easy to run and repeat.
4. Fit in one weekend.

## Options considered

| Option | Fit with the role | Keeps SQL visible | Weekend effort |
|---|---|---|---|
| **TypeScript on Node.js** | Mandatory skill | Yes, with a plain SQL driver | Low |
| Go (standard library + plain SQL driver) | A plus, not required | Yes | Low–medium |
| TypeScript API + Go worker | Shows both | Yes | High: two codebases, rules written twice; conflicts with ADR 0001 |
| Laravel (PHP) or a Laravel-style Go framework | Not in Stockbit's stack | Usually hidden behind an ORM | Low for someone who knows Laravel |

## Decision

**TypeScript on Node.js for the whole project**, following the job posting.

| Concern | Choice | Why |
|---|---|---|
| Runtime | Node.js, current LTS | The posting names Node.js |
| Language | TypeScript, strict mode | Mandatory in the posting |
| HTTP | Fastify | Small and fast, with request validation built in; little framework to explain |
| Database | PostgreSQL in Docker Compose on port **55433** | Ports 5432 and 55432 are already taken by other local projects |
| DB access | `pg` (node-postgres) with plain SQL | Every query that protects money is visible in the code; no ORM |
| Migrations | Numbered `.sql` files and a short runner script | No migration framework to learn or explain |
| Tests | Vitest, against a real PostgreSQL | Concurrency tests mean nothing against a mock database |
| Load test | k6 (separate binary, scripts in JavaScript) | Scripts read like the rest of the code; good burst control |
| Metrics | `prom-client`, exposed on `/metrics` | Latency, error rate and orders waiting, scraped during the load test |
| Logs | Fastify's built-in logger | Structured JSON logs at no extra cost |
| Lint and format | Biome | One fast tool for both |

**Money in code.** Amounts are whole rupiah, stored as `bigint` in
PostgreSQL. The reserved amount, fee included, is rounded **up**, so we can
never reserve less than the order could cost. In TypeScript, amounts are
checked to be within the safe integer range when read from the database.

**Dependencies.** Runtime: `fastify`, `pg`, `prom-client`. Development:
`typescript`, `@types/node`, `@types/pg`, `vitest`, `@biomejs/biome`. k6 and
Docker are installed outside the project. Exact versions are pinned when the
project is set up; adding anything else needs a reason in the commit message.

## Rejected alternatives

- **Go for everything.** A strong fintech choice, and Stockbit's crypto team
  prefers it, but this role lists Go only as a plus. TypeScript shows the
  required skill. A Go rewrite of the worker goes in "what I'd do next".
- **TypeScript API with a Go worker.** Two codebases, the money rules written
  twice, and it breaks the single-codebase decision in ADR 0001.
- **Laravel or a Laravel-style Go framework.** Not in Stockbit's stack, and
  their ORMs tend to hide the exact SQL this project exists to show.
- **Bun instead of Node.js.** Fast and pleasant, but the posting names
  Node.js, and we don't want runtime differences to be an interview topic.
- **An ORM (Prisma, Drizzle, TypeORM) or query builder.** They add a layer
  between the reader and the queries that keep money safe. Plain SQL is
  shorter here, not longer.
- **NestJS.** A full framework with dependency injection and decorators;
  far more structure than three modules need.
- **A full monitoring stack (Prometheus server, Grafana).** Too much setup for
  a weekend. The `/metrics` endpoint plus k6's own summary are enough for the
  README charts.

## Consequences

**Positive**

- The project demonstrates the posting's mandatory skill directly.
- One language, one test runner, one lint tool, one `package.json`.
- Every money-related query is plain SQL in the repository, easy to review.

**Negative / accepted**

- Node.js runs our code on one thread. Fine for this mostly-waiting workload;
  CPU-heavy work would need a different approach.
- No ORM means writing row-to-object mapping by hand for a few tables.
- No Go code in the project. Covered in the README's "what I'd do next".
- `pg` returns `bigint` columns as strings; conversion must be explicit and
  tested.

**Follow-ups**

- Set up the project: `package.json`, TypeScript config, Biome, Vitest,
  Docker Compose for PostgreSQL, and one passing smoke test.
