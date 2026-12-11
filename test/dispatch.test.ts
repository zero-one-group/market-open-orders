import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import {
	Dispatcher,
	WorkerAlreadyRunning,
} from "../src/dispatch/dispatcher.ts";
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

async function startDispatcher(exchange: FakeExchange) {
	const d = new Dispatcher(pool, exchange);
	running.push(d);
	await d.start();
	return d;
}

async function submit(key: string) {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
	return res.json().orderId as string;
}

async function order(id: string) {
	const { rows } = await pool.query(
		"SELECT status, reject_reason, attempts FROM orders WHERE id = $1",
		[id],
	);
	return rows[0];
}

async function account() {
	const { rows } = await pool.query(
		"SELECT cash_available, cash_reserved FROM accounts WHERE user_id = 'user-1'",
	);
	return rows[0];
}

test("the worker sends accepted orders to the exchange and marks them SENT", async () => {
	const exchange = new FakeExchange();
	const dispatcher = await startDispatcher(exchange);
	const a = await submit("k-1");
	const b = await submit("k-2");

	await dispatcher.tick();

	expect(await order(a)).toMatchObject({ status: "SENT", attempts: 1 });
	expect(await order(b)).toMatchObject({ status: "SENT", attempts: 1 });
	expect(exchange.received).toBe(2);
	expect((await account()).cash_reserved).toBe("200300"); // still held
});

test("an order the exchange refuses is EXCHANGE_REJECTED and its money released", async () => {
	const dispatcher = await startDispatcher(new FakeExchange({ rejectRate: 1 }));
	const id = await submit("k-1");

	await dispatcher.tick();

	expect(await order(id)).toMatchObject({
		status: "EXCHANGE_REJECTED",
		reject_reason: "exchange_refused",
	});
	expect(await account()).toEqual({
		cash_available: "1000000",
		cash_reserved: "0",
	});
});

test("a second worker can't start while one is running", async () => {
	await startDispatcher(new FakeExchange());

	await expect(startDispatcher(new FakeExchange())).rejects.toBeInstanceOf(
		WorkerAlreadyRunning,
	);
});
