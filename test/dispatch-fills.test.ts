import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeExchange } from "../src/exchange/fake.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });
const running: Dispatcher[] = [];

beforeEach(async () => {
	await resetDb(pool);
	await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId: "user-1", startingCash: 1_000_000 },
	});
});

afterEach(async () => {
	await Promise.all(running.splice(0).map((d) => d.stop()));
});

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("a fill below the limit moves the cost to spent and releases the rest", async () => {
	// Fills 1% below the limit: 990 instead of 1,000.
	const exchange = new FakeExchange({
		priceImprovementBps: 100,
		random: () => 1,
	});
	const dispatcher = new Dispatcher(pool, exchange, { fillCheckDelayMs: 0 });
	running.push(dispatcher);
	await dispatcher.start();

	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-1" },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
	const id = res.json().orderId;

	await dispatcher.tick(); // sent, then filled in the same tick

	// 100 × 990 = 99,000 + fee 148.5 → 149 = 99,149. Reserved was 100,150.
	const order = await pool.query(
		"SELECT status, fill_price, fill_cost FROM orders WHERE id = $1",
		[id],
	);
	expect(order.rows[0]).toEqual({
		status: "FILLED",
		fill_price: "990",
		fill_cost: "99149",
	});
	const view = await app.inject({
		method: "GET",
		url: `/orders/${id}`,
		headers: { "x-user-id": "user-1" },
	});
	expect(view.json()).toMatchObject({
		status: "FILLED",
		reservedAmount: 100150,
		fillPrice: 990,
		fillCost: 99149,
	});
	const account = await pool.query(
		"SELECT cash_available, cash_reserved, cash_spent FROM accounts",
	);
	expect(account.rows[0]).toEqual({
		cash_available: "900851",
		cash_reserved: "0",
		cash_spent: "99149",
	});
});
