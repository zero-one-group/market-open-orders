-- Dispatch bookkeeping (ADR 0001, "Dispatch").
-- next_attempt_at: when the worker should next act on the order (send,
-- look up, or check for a fill, depending on status).
ALTER TABLE orders
	ADD COLUMN attempts        integer NOT NULL DEFAULT 0,
	ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
	ADD COLUMN last_error      text;

CREATE INDEX orders_status_next_attempt_idx ON orders (status, next_attempt_at);
