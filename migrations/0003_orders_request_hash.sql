-- Fingerprint of the order body, so a reused Idempotency-Key with a
-- different order can be refused (ADR 0001, "Acceptance", step 1).
-- Rows from before this column get '' and will never match a retry.
ALTER TABLE orders ADD COLUMN request_hash text NOT NULL DEFAULT '';
ALTER TABLE orders ALTER COLUMN request_hash DROP DEFAULT;
