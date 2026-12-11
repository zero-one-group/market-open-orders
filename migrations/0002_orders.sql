-- Orders and their lifecycle (ADR 0001, "Order statuses and what happens
-- to the money"). Weekend scope: buy limit orders only.
CREATE TABLE orders (
	id              bigserial PRIMARY KEY,
	user_id         text NOT NULL REFERENCES accounts (user_id),
	idempotency_key text NOT NULL,
	symbol          text NOT NULL,
	qty             bigint NOT NULL CHECK (qty > 0),
	limit_price     bigint NOT NULL CHECK (limit_price > 0),
	-- qty × limit_price × (1 + buy fee), rounded up.
	reserved_amount bigint NOT NULL CHECK (reserved_amount > 0),
	status          text NOT NULL CHECK (status IN (
		'REJECTED', 'ACCEPTED', 'CANCELLED', 'DISPATCHING', 'SENT',
		'UNKNOWN', 'FILLED', 'EXCHANGE_REJECTED', 'FAILED'
	)),
	reject_reason   text,
	created_at      timestamptz NOT NULL DEFAULT now(),
	updated_at      timestamptz NOT NULL DEFAULT now(),
	UNIQUE (user_id, idempotency_key)
);
