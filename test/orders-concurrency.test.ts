import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool, resetDb } from "./helpers.ts";

// Real parallelism: each request gets its own connection from a pool of 20,
// so the reservations really race inside PostgreSQL.
const pool = createTestPool(20);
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

function submit(key: string) {
	// 100 × 1,000 + 0.15% fee = 100,150 per order. 1,000,000 covers 9 of them.
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
}

async function moneyState() {
	const { rows } = await pool.query(
		`SELECT a.cash_available, a.cash_reserved, a.cash_spent, a.starting_cash,
		        (SELECT coalesce(sum(reserved_amount), 0) FROM orders
		          WHERE user_id = a.user_id AND status = 'ACCEPTED') AS held
		 FROM accounts a WHERE a.user_id = 'user-1'`,
	);
	return rows[0];
}

test("50 parallel orders that together exceed the balance: exactly 9 accepted, never overspent", async () => {
	const responses = await Promise.all(
		Array.from({ length: 50 }, (_, i) => submit(`k-${i}`)),
	);

	const statuses = responses.map((r) => r.json().status);
	expect(responses.every((r) => r.statusCode === 201)).toBe(true);
	expect(statuses.filter((s) => s === "ACCEPTED")).toHaveLength(9);
	expect(statuses.filter((s) => s === "REJECTED")).toHaveLength(41);

	const state = await moneyState();
	expect(state).toEqual({
		cash_available: "98650",
		cash_reserved: "901350",
		cash_spent: "0",
		starting_cash: "1000000",
		held: "901350", // reserved money matches the accepted orders exactly
	});
});

test("20 parallel retries with the same key: one order, one reservation", async () => {
	const responses = await Promise.all(
		Array.from({ length: 20 }, () => submit("same-key")),
	);

	const orderIds = new Set(responses.map((r) => r.json().orderId));
	expect(responses.every((r) => r.statusCode === 201)).toBe(true);
	expect(orderIds.size).toBe(1);

	const { rows } = await pool.query("SELECT count(*) AS n FROM orders");
	expect(rows[0].n).toBe("1");
	expect((await moneyState()).cash_reserved).toBe("100150");
});
