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

function submit(key: string, qty: number) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: { symbol: "BBCA", qty, limitPrice: 9_000 },
	});
}

function cancel(orderId: string) {
	return app.inject({
		method: "POST",
		url: `/orders/${orderId}/cancel`,
		headers: { "x-user-id": "user-1" },
	});
}

test("cancelling an accepted order releases all of its reserved money", async () => {
	const { orderId } = (await submit("k-1", 100)).json();

	const res = await cancel(orderId);

	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({ orderId, status: "CANCELLED" });
	const { rows } = await pool.query(
		"SELECT cash_available, cash_reserved FROM accounts WHERE user_id = 'user-1'",
	);
	expect(rows[0]).toEqual({ cash_available: "1000000", cash_reserved: "0" });
});

test("an order that was never accepted can't be cancelled", async () => {
	const { orderId } = (await submit("k-2", 200)).json(); // REJECTED: too big

	const res = await cancel(orderId);

	expect(res.statusCode).toBe(409);
	expect(res.json()).toEqual({
		error: "order_not_cancellable",
		status: "REJECTED",
	});
});
