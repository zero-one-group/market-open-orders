// Break-it pass, group 2: duplicate requests. The service has no inbound
// webhooks (ADR 0001); the duplicate cases are client retries and cancels.
import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../../src/app.ts";
import { createTestPool, resetDb } from "../helpers.ts";

const pool = createTestPool(20);
const app = buildApp({ pool });

const ORDER = { symbol: "BBRI", qty: 100, limitPrice: 1_000 }; // costs 100,150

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

function submit(userId: string, key: string, payload: object = ORDER) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": userId, "idempotency-key": key },
		payload,
	});
}

function cancel(userId: string, orderId: string) {
	return app.inject({
		method: "POST",
		url: `/orders/${orderId}/cancel`,
		headers: { "x-user-id": userId },
	});
}

async function account(userId: string) {
	const { rows } = await pool.query(
		"SELECT cash_available, cash_reserved FROM accounts WHERE user_id = $1",
		[userId],
	);
	return rows[0];
}

test("the same key from two different users places two independent orders", async () => {
	const a = await submit("user-1", "shared-key");
	const b = await submit("user-2", "shared-key");

	expect(a.json().status).toBe("ACCEPTED");
	expect(b.json().status).toBe("ACCEPTED");
	expect(a.json().orderId).not.toBe(b.json().orderId);
	expect(b.headers["idempotent-replayed"]).toBeUndefined();
});

test("a retry whose JSON lists the fields in another order is a replay, not a conflict", async () => {
	const first = await submit("user-1", "k-1", {
		symbol: "BBRI",
		qty: 100,
		limitPrice: 1_000,
	});
	const retry = await submit("user-1", "k-1", {
		limitPrice: 1_000,
		qty: 100,
		symbol: "BBRI",
	});

	expect(retry.statusCode).toBe(201);
	expect(retry.json().orderId).toBe(first.json().orderId);
});

test("parallel requests with one key but different orders: one order, the rest 422", async () => {
	const responses = await Promise.all(
		Array.from({ length: 10 }, (_, i) =>
			submit("user-1", "k-race", { ...ORDER, qty: 100 + i }),
		),
	);

	const created = responses.filter((r) => r.statusCode === 201);
	const refused = responses.filter((r) => r.statusCode === 422);
	expect(created).toHaveLength(1);
	expect(refused).toHaveLength(9);
	const { rows } = await pool.query("SELECT count(*)::int AS n FROM orders");
	expect(rows[0].n).toBe(1);
});

test("retrying after a cancel reports the cancelled order and does not reserve again", async () => {
	const { orderId } = (await submit("user-1", "k-1")).json();
	await cancel("user-1", orderId);

	const retry = await submit("user-1", "k-1");

	expect(retry.json()).toMatchObject({ orderId, status: "CANCELLED" });
	expect(await account("user-1")).toEqual({
		cash_available: "1000000",
		cash_reserved: "0",
	});
});

test("retrying a rejected order after money frees up still returns the rejection", async () => {
	// Fill the account, so the next order is rejected.
	const big = await submit("user-1", "k-big", {
		symbol: "BBRI",
		qty: 900,
		limitPrice: 1_000,
	});
	const rejected = await submit("user-1", "k-small");
	expect(rejected.json().status).toBe("REJECTED");

	await cancel("user-1", big.json().orderId);
	const retry = await submit("user-1", "k-small");

	// Same key means same answer; a new attempt needs a new key.
	expect(retry.json()).toMatchObject({ status: "REJECTED" });
	expect((await account("user-1")).cash_reserved).toBe("0");
});

test("cancelling the same order twice releases the money once", async () => {
	const { orderId } = (await submit("user-1", "k-1")).json();

	const first = await cancel("user-1", orderId);
	const second = await cancel("user-1", orderId);

	expect(first.statusCode).toBe(200);
	expect(second.statusCode).toBe(200);
	expect(await account("user-1")).toEqual({
		cash_available: "1000000",
		cash_reserved: "0",
	});
});

test("a user can't cancel another user's order, even knowing its ID", async () => {
	const { orderId } = (await submit("user-1", "k-1")).json();

	const res = await cancel("user-2", orderId);

	expect(res.statusCode).toBe(404);
	expect((await account("user-1")).cash_reserved).toBe("100150");
});
