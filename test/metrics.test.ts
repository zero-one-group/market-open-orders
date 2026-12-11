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

test("/metrics reports request latency, submission outcomes and orders waiting", async () => {
	await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-1" },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});

	const res = await app.inject({ method: "GET", url: "/metrics" });

	expect(res.statusCode).toBe(200);
	expect(res.body).toContain('orders_submitted_total{outcome="accepted"} 1');
	expect(res.body).toContain('orders_by_status{status="ACCEPTED"} 1');
	expect(res.body).toMatch(
		/http_request_duration_seconds_count\{method="POST",route="\/orders",status_code="201"\} 1/,
	);
});
