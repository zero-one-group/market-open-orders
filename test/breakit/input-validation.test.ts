// Break-it pass, group 1: malformed payloads, missing fields, boundary values.
// Written against BRIEF.md and ADR 0001/0002, not against the current code.
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../../src/app.ts";
import { MAX_RUPIAH } from "../../src/money.ts";
import { createTestPool, resetDb } from "../helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });

const GOOD_HEADERS = { "x-user-id": "user-1", "idempotency-key": "k-1" };
const GOOD_ORDER = { symbol: "BBRI", qty: 100, limitPrice: 1_000 }; // costs 100,150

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

function postOrder(
	payload: unknown,
	headers: Record<string, string> = GOOD_HEADERS,
) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers,
		payload: payload as object,
	});
}

async function orderCount(): Promise<number> {
	const { rows } = await pool.query("SELECT count(*)::int AS n FROM orders");
	return rows[0].n;
}

describe("POST /orders rejects malformed orders with 400 and stores nothing", () => {
	test.each([
		["empty body", {}],
		["missing symbol", { qty: 100, limitPrice: 1_000 }],
		["missing qty", { symbol: "BBRI", limitPrice: 1_000 }],
		["missing limitPrice", { symbol: "BBRI", qty: 100 }],
		["qty 0", { ...GOOD_ORDER, qty: 0 }],
		["negative qty", { ...GOOD_ORDER, qty: -100 }],
		["fractional qty", { ...GOOD_ORDER, qty: 1.5 }],
		["qty above maximum", { ...GOOD_ORDER, qty: MAX_RUPIAH + 1 }],
		["limitPrice 0", { ...GOOD_ORDER, limitPrice: 0 }],
		["lowercase symbol", { ...GOOD_ORDER, symbol: "bbri" }],
		["empty symbol", { ...GOOD_ORDER, symbol: "" }],
		["symbol with a space", { ...GOOD_ORDER, symbol: "BB RI" }],
		["13-character symbol", { ...GOOD_ORDER, symbol: "ABCDEFGHIJKLM" }],
		["qty as a string", { ...GOOD_ORDER, qty: "100" }],
		["qty as a boolean", { ...GOOD_ORDER, qty: true }],
		["qty as null", { ...GOOD_ORDER, qty: null }],
		["qty wrapped in an array", { ...GOOD_ORDER, qty: [100] }],
		["limitPrice as a string", { ...GOOD_ORDER, limitPrice: "1000" }],
		["unknown field side=SELL", { ...GOOD_ORDER, side: "SELL" }],
		["unknown field orderType=MARKET", { ...GOOD_ORDER, orderType: "MARKET" }],
	])("%s", async (_name, payload) => {
		const res = await postOrder(payload);

		expect(res.statusCode).toBe(400);
		expect(await orderCount()).toBe(0);
	});
});

describe("POST /orders rejects bad headers with 400", () => {
	test.each([
		["missing Idempotency-Key", { "x-user-id": "user-1" }],
		["missing x-user-id", { "idempotency-key": "k-1" }],
		["empty Idempotency-Key", { ...GOOD_HEADERS, "idempotency-key": "" }],
		[
			"129-char Idempotency-Key",
			{ ...GOOD_HEADERS, "idempotency-key": "k".repeat(129) },
		],
		[
			"Idempotency-Key with spaces",
			{ ...GOOD_HEADERS, "idempotency-key": "k 1" },
		],
		["x-user-id with a slash", { ...GOOD_HEADERS, "x-user-id": "user/1" }],
	])("%s", async (_name, headers) => {
		const res = await postOrder(GOOD_ORDER, headers);

		expect(res.statusCode).toBe(400);
		expect(await orderCount()).toBe(0);
	});
});

describe("POST /orders transport errors", () => {
	test("malformed JSON is a 400, not a 500", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/orders",
			headers: { ...GOOD_HEADERS, "content-type": "application/json" },
			payload: '{"symbol": "BBRI", "qty": 100,',
		});
		expect(res.statusCode).toBe(400);
	});

	test("a non-JSON content type is refused (400 or 415) and stores nothing", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/orders",
			headers: { ...GOOD_HEADERS, "content-type": "text/plain" },
			payload: "symbol=BBRI&qty=100&limitPrice=1000",
		});
		expect([400, 415]).toContain(res.statusCode);
		expect(await orderCount()).toBe(0);
	});
});

describe("POST /orders boundary values", () => {
	test("an order costing exactly the available balance is accepted and leaves 0", async () => {
		await resetDb(pool);
		await app.inject({
			method: "POST",
			url: "/accounts",
			payload: { userId: "user-1", startingCash: 100_150 },
		});

		const res = await postOrder(GOOD_ORDER);

		expect(res.json().status).toBe("ACCEPTED");
		const { rows } = await pool.query("SELECT cash_available FROM accounts");
		expect(rows[0].cash_available).toBe("0");
	});

	test("an order costing 1 rupiah more than the balance is rejected", async () => {
		await resetDb(pool);
		await app.inject({
			method: "POST",
			url: "/accounts",
			payload: { userId: "user-1", startingCash: 100_149 },
		});

		const res = await postOrder(GOOD_ORDER);

		expect(res.json()).toMatchObject({
			status: "REJECTED",
			rejectReason: "insufficient_funds",
		});
	});

	test("qty × price that would overflow the maximum amount is a 400", async () => {
		const res = await postOrder({
			symbol: "BBRI",
			qty: MAX_RUPIAH,
			limitPrice: MAX_RUPIAH,
		});

		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({ error: "amount_too_large" });
	});

	test("an order for an account that doesn't exist is a 404", async () => {
		const res = await postOrder(GOOD_ORDER, {
			...GOOD_HEADERS,
			"x-user-id": "nobody",
		});

		expect(res.statusCode).toBe(404);
		expect(await orderCount()).toBe(0);
	});
});

describe("POST /accounts rejects bad input with 400", () => {
	test.each([
		["negative startingCash", { userId: "user-9", startingCash: -1 }],
		[
			"startingCash above maximum",
			{ userId: "user-9", startingCash: MAX_RUPIAH + 1 },
		],
		["startingCash as a string", { userId: "user-9", startingCash: "1000" }],
		["startingCash as null", { userId: "user-9", startingCash: null }],
		["65-character userId", { userId: "u".repeat(65), startingCash: 1 }],
		["unknown field", { userId: "user-9", startingCash: 1, isAdmin: true }],
	])("%s", async (_name, payload) => {
		const res = await app.inject({ method: "POST", url: "/accounts", payload });

		expect(res.statusCode).toBe(400);
		const { rows } = await pool.query(
			"SELECT count(*)::int AS n FROM accounts WHERE user_id <> 'user-1'",
		);
		expect(rows[0].n).toBe(0);
	});
});

describe("GET /orders/:orderId rejects bad IDs with 400", () => {
	test.each([["abc"], ["0"], ["-1"], ["1.5"], ["1".repeat(19)]])(
		"%s",
		async (id) => {
			const res = await app.inject({
				method: "GET",
				url: `/orders/${id}`,
				headers: { "x-user-id": "user-1" },
			});
			expect(res.statusCode).toBe(400);
		},
	);
});
