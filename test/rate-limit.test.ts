import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
let now = 0;
const app = buildApp({
	pool,
	rateLimit: { perSecond: 2, burst: 3, now: () => now },
});

beforeEach(async () => {
	now = 0;
	await resetDb(pool);
});

afterAll(async () => {
	await app.close();
	await pool.end();
});

function status(userId: string) {
	return app.inject({
		method: "GET",
		url: "/orders/1",
		headers: { "x-user-id": userId },
	});
}

test("a user over their limit gets 429 with Retry-After; others are unaffected", async () => {
	const burst = [
		await status("busy"),
		await status("busy"),
		await status("busy"),
	];
	expect(burst.map((r) => r.statusCode)).toEqual([404, 404, 404]); // allowed

	const over = await status("busy");
	expect(over.statusCode).toBe(429);
	expect(over.headers["retry-after"]).toBe("1");

	expect((await status("calm")).statusCode).toBe(404); // someone else: fine

	now = 500; // half a second later, one token is back (2 per second)
	expect((await status("busy")).statusCode).toBe(404);
});
