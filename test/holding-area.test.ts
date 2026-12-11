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
		payload: { userId: "user-1", startingCash: 10_000_000 },
	});
});

afterAll(async () => {
	await app.close();
	await pool.end();
});

async function orderIn(status: string, key: string, minutesAgo = 0) {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
	const id = res.json().orderId;
	await pool.query(
		`UPDATE orders SET status = $2,
		   updated_at = now() - $3 * interval '1 minute' WHERE id = $1`,
		[id, status, minutesAgo],
	);
	return id;
}

test("holding area lists failed orders and long-UNKNOWN orders, not healthy ones", async () => {
	const failed = await orderIn("FAILED", "k-1");
	const stuck = await orderIn("UNKNOWN", "k-2", 5);
	await orderIn("UNKNOWN", "k-3", 0); // too recent to worry about
	await orderIn("SENT", "k-4");

	const res = await app.inject({ method: "GET", url: "/ops/holding-area" });

	expect(res.statusCode).toBe(200);
	const ids = res.json().orders.map((o: { orderId: string }) => o.orderId);
	expect(ids.sort()).toEqual([failed, stuck].sort());
});
