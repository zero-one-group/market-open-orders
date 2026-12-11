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

async function accountRow(userId: string) {
	const { rows } = await pool.query(
		"SELECT cash_available, cash_reserved, cash_spent FROM accounts WHERE user_id = $1",
		[userId],
	);
	return rows[0];
}

test("POST /orders accepts a buy and reserves price × qty plus the 0.15% fee", async () => {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-1" },
		payload: { symbol: "BBCA", qty: 100, limitPrice: 9_000 },
	});

	// 100 × 9,000 = 900,000; fee 0.15% = 1,350.
	expect(res.statusCode).toBe(201);
	expect(res.json()).toMatchObject({
		status: "ACCEPTED",
		symbol: "BBCA",
		qty: 100,
		limitPrice: 9_000,
		reservedAmount: 901_350,
		rejectReason: null,
	});
	expect(await accountRow("user-1")).toEqual({
		cash_available: "98650",
		cash_reserved: "901350",
		cash_spent: "0",
	});
});

test("POST /orders stores a rejected order and reserves nothing when funds are short", async () => {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-2" },
		payload: { symbol: "BBCA", qty: 200, limitPrice: 9_000 },
	});

	expect(res.statusCode).toBe(201);
	expect(res.json()).toMatchObject({
		status: "REJECTED",
		rejectReason: "insufficient_funds",
	});
	expect(await accountRow("user-1")).toEqual({
		cash_available: "1000000",
		cash_reserved: "0",
		cash_spent: "0",
	});
});
