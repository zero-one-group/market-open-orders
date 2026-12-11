import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });

beforeEach(async () => {
	await resetDb(pool);
	for (const userId of ["user-1", "user-2"]) {
		await app.inject({
			method: "POST",
			url: "/accounts",
			payload: { userId, startingCash: 1_000_000 },
		});
	}
});

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("GET /orders/:orderId returns the caller's order and hides it from others", async () => {
	const submitted = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-1" },
		payload: { symbol: "TLKM", qty: 100, limitPrice: 3_000 },
	});
	const { orderId } = submitted.json();

	const mine = await app.inject({
		method: "GET",
		url: `/orders/${orderId}`,
		headers: { "x-user-id": "user-1" },
	});
	expect(mine.statusCode).toBe(200);
	expect(mine.json()).toEqual(submitted.json());

	const theirs = await app.inject({
		method: "GET",
		url: `/orders/${orderId}`,
		headers: { "x-user-id": "user-2" },
	});
	expect(theirs.statusCode).toBe(404);
});
