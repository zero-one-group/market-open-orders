import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });

beforeEach(async () => {
	await resetDb(pool);
	await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId: "user-1", startingCash: 1_000_000 },
	});
});

afterAll(async () => {
	await app.close();
	await pool.end();
});

function submit(key: string, payload: object) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload,
	});
}

test("retrying with the same Idempotency-Key returns the original order and reserves once", async () => {
	const order = { symbol: "BBCA", qty: 100, limitPrice: 9_000 };

	const first = await submit("k-1", order);
	const retry = await submit("k-1", order);

	expect(retry.statusCode).toBe(201);
	expect(retry.headers["idempotent-replayed"]).toBe("true");
	expect(retry.json()).toEqual(first.json());

	const { rows } = await pool.query(
		"SELECT cash_reserved, (SELECT count(*) FROM orders) AS orders FROM accounts",
	);
	expect(rows[0]).toEqual({ cash_reserved: "901350", orders: "1" });
});

test("reusing an Idempotency-Key for a different order is refused with 422", async () => {
	await submit("k-1", { symbol: "BBCA", qty: 100, limitPrice: 9_000 });

	const res = await submit("k-1", {
		symbol: "BBCA",
		qty: 1,
		limitPrice: 9_000,
	});

	expect(res.statusCode).toBe(422);
	expect(res.json()).toEqual({ error: "idempotency_key_reused" });
});
