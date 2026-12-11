import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { findInconsistentAccounts } from "../src/consistency.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeExchange } from "../src/exchange/fake.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool(20);
const app = buildApp({ pool });

beforeEach(() => resetDb(pool));

afterAll(async () => {
	await app.close();
	await pool.end();
});

// Small seeded generator, so a failure can be replayed.
function seeded(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

test("books balance after 100 orders, cancels and a misbehaving exchange", async () => {
	const random = seeded(42);
	const users = ["u1", "u2", "u3", "u4"];
	for (const userId of users) {
		await app.inject({
			method: "POST",
			url: "/accounts",
			payload: { userId, startingCash: 2_000_000 },
		});
	}
	const exchange = new FakeExchange({
		rejectRate: 0.1,
		lostRequestRate: 0.1,
		lostResponseRate: 0.1,
		lookupTimeoutRate: 0.1,
		priceImprovementBps: 50,
		random,
	});
	const dispatcher = new Dispatcher(pool, exchange, {
		maxAttempts: 3,
		retryDelayMs: 0,
		lookupDelayMs: 0,
		fillCheckDelayMs: 0,
	});
	await dispatcher.start();
	try {
		const submitted = await Promise.all(
			Array.from({ length: 100 }, (_, i) =>
				app.inject({
					method: "POST",
					url: "/orders",
					headers: {
						"x-user-id": users[i % users.length] as string,
						"idempotency-key": `k-${i}`,
					},
					payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 + (i % 7) },
				}),
			),
		);
		// Cancel some while the worker is running.
		const cancels = submitted
			.filter((_, i) => i % 5 === 0)
			.map((r) =>
				app.inject({
					method: "POST",
					url: `/orders/${r.json().orderId}/cancel`,
					headers: { "x-user-id": users[0] as string },
				}),
			);
		for (let i = 0; i < 30; i++) await dispatcher.tick();
		await Promise.all(cancels);
		for (let i = 0; i < 30; i++) await dispatcher.tick();

		expect(await findInconsistentAccounts(pool)).toEqual([]);
		const { rows } = await pool.query(
			"SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status",
		);
		// Every order reached a final state except ones still waiting on the
		// exchange; none were lost.
		const total = rows.reduce((sum, r) => sum + r.n, 0);
		expect(total).toBe(100);
	} finally {
		await dispatcher.stop();
	}
});

test("a tampered balance is reported", async () => {
	await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId: "u1", startingCash: 1_000 },
	});
	await pool.query(
		"UPDATE accounts SET cash_reserved = 10, cash_available = 990",
	);

	expect(await findInconsistentAccounts(pool)).toEqual([
		{
			userId: "u1",
			problem: "reserved_mismatch",
			detail: "reserved 10 ≠ held by orders 0",
		},
	]);
});
