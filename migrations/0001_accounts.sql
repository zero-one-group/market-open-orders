-- Buying power per user, in whole rupiah (ADR 0001, ADR 0002).
-- starting_cash lets us check that no rupiah is created or lost:
-- cash_available + cash_reserved + cash_spent = starting_cash.
CREATE TABLE accounts (
	user_id        text PRIMARY KEY,
	starting_cash  bigint NOT NULL CHECK (starting_cash >= 0),
	cash_available bigint NOT NULL CHECK (cash_available >= 0),
	cash_reserved  bigint NOT NULL DEFAULT 0 CHECK (cash_reserved >= 0),
	cash_spent     bigint NOT NULL DEFAULT 0 CHECK (cash_spent >= 0),
	created_at     timestamptz NOT NULL DEFAULT now(),
	updated_at     timestamptz NOT NULL DEFAULT now(),
	CHECK (cash_available + cash_reserved + cash_spent = starting_cash)
);
