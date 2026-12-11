# market-open-orders

Weekend portfolio project. Problem and scope: [BRIEF.md](BRIEF.md).
Architecture and money rules: [ADR/0001-architecture.md](ADR/0001-architecture.md).

## Rules for this repo (apply to every task)

- Work in small increments. One logical change per commit.
- Before each commit, run the tests that exist so far. Never commit failing
  tests unless the commit message says `test: failing test for <bug>`.
- Use Conventional Commits: `feat:`, `fix:`, `test:`, `docs:`, `chore:`,
  `ci:`, `refactor:`.
- Commit message body: one line on WHY, not just what.
- After each commit, show the commit message and a 2-line summary, then wait
  for "next" before continuing.
- Never squash or rewrite history.
