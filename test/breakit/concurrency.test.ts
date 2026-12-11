// Break-it pass, group 3: races. "The last item in stock" here is the last
// rupiah of buying power.
import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../../src/app.ts";
import { createTestPool, resetDb } from "../helpers.ts";

const pool = createTestPool(20);
const app = buildApp({ pool });

const ORDER = { symbol: "BBRI", qty: 100, limitPrice: 1_000 }; // costs 100,150

beforeEach(() => resetDb(pool));

afterAll(async () => {
	await app.close();
	await pool.end();
});

async function openAccount(userId: string, startingCash: number) {
	await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId, startingCash },
	});
}

function submit(userId: string, key: string) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": userId, "idempotency-key": key },
		payload: ORDER,
	});
}

function cancel(userId: string, orderId: string) {
	return app.inject({
		method: "POST",
		url: `/orders/${orderId}/cancel`,
		headers: { "x-user-id": userId },
	});
}

// Every account: money is conserved, and reserved money equals what its
// live orders hold.
async function inconsistentAccounts() {
	const { rows } = await pool.query(
		`SELECT a.user_id FROM accounts a
		 WHERE a.cash_available + a.cash_reserved + a.cash_spent <> a.starting_cash
		    OR a.cash_reserved <> (
		         SELECT coalesce(sum(o.reserved_amount), 0) FROM orders o
		         WHERE o.user_id = a.user_id AND o.status = 'ACCEPTED')`,
	);
	return rows;
}

test("30 parallel orders for the last 100,150 rupiah: exactly one wins", async () => {
	await openAccount("user-1", 100_150);

	const responses = await Promise.all(
		Array.from({ length: 30 }, (_, i) => submit("user-1", `k-${i}`)),
	);

	const accepted = responses.filter((r) => r.json().status === "ACCEPTED");
	expect(accepted).toHaveLength(1);
	const { rows } = await pool.query("SELECT cash_available FROM accounts");
	expect(rows[0].cash_available).toBe("0");
	expect(await inconsistentAccounts()).toEqual([]);
});

test("10 users × 10 parallel orders each: no deadlocks, every balance correct", async () => {
	const users = Array.from({ length: 10 }, (_, i) => `user-${i}`);
	for (const u of users) await openAccount(u, 500_000); // covers 4 orders

	const responses = await Promise.all(
		users.flatMap((u) =>
			Array.from({ length: 10 }, (_, i) => submit(u, `k-${i}`)),
		),
	);

	expect(responses.every((r) => r.statusCode === 201)).toBe(true);
	const { rows } = await pool.query(
		`SELECT user_id, count(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted
		 FROM orders GROUP BY user_id`,
	);
	expect(rows.every((r) => r.accepted === 4)).toBe(true);
	expect(await inconsistentAccounts()).toEqual([]);
});

test("two parallel cancels of one order release its money once", async () => {
	await openAccount("user-1", 1_000_000);
	const { orderId } = (await submit("user-1", "k-1")).json();

	const results = await Promise.all([
		cancel("user-1", orderId),
		cancel("user-1", orderId),
		cancel("user-1", orderId),
	]);

	expect(results.every((r) => r.statusCode === 200)).toBe(true);
	const { rows } = await pool.query(
		"SELECT cash_available, cash_reserved FROM accounts",
	);
	expect(rows[0]).toEqual({ cash_available: "1000000", cash_reserved: "0" });
});

test("cancels racing new orders on the same account keep the books balanced", async () => {
	await openAccount("user-1", 500_000);
	const placed = await Promise.all(
		Array.from({ length: 4 }, (_, i) => submit("user-1", `first-${i}`)),
	);

	await Promise.all([
		...placed.map((r) => cancel("user-1", r.json().orderId)),
		...Array.from({ length: 8 }, (_, i) => submit("user-1", `second-${i}`)),
	]);

	expect(await inconsistentAccounts()).toEqual([]);
	const { rows } = await pool.query(
		"SELECT cash_available::bigint >= 0 AS ok FROM accounts",
	);
	expect(rows[0].ok).toBe(true);
});

test("200 parallel requests through a pool of 5 connections all complete", async () => {
	const small = createTestPool(5);
	const smallApp = buildApp({ pool: small });
	try {
		await openAccount("user-1", 100_000_000);

		const responses = await Promise.all(
			Array.from({ length: 200 }, (_, i) =>
				smallApp.inject({
					method: "POST",
					url: "/orders",
					headers: { "x-user-id": "user-1", "idempotency-key": `k-${i}` },
					payload: ORDER,
				}),
			),
		);

		expect(responses.every((r) => r.statusCode === 201)).toBe(true);
		expect(await inconsistentAccounts()).toEqual([]);
	} finally {
		await smallApp.close();
		await small.end();
	}
});
