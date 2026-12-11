-- Fill details (ADR 0001, "Fills"). Fills are all-or-nothing in this scope.
-- fill_cost = qty × fill_price plus the buy fee, rounded up; never more
-- than reserved_amount, because fill_price never exceeds the limit price.
ALTER TABLE orders
	ADD COLUMN fill_price bigint CHECK (fill_price > 0),
	ADD COLUMN fill_cost  bigint CHECK (fill_cost > 0 AND fill_cost <= reserved_amount);
