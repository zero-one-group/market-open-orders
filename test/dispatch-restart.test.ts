import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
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

// Leaves an order exactly as a worker that crashed mid-send would.
async function orderStuckMidSend(): Promise<string> {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": "k-1" },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
	const id = res.json().orderId;
	await pool.query(
		"UPDATE orders SET status = 'DISPATCHING', attempts = 1 WHERE id = $1",
		[id],
	);
	return id;
}

async function restartWorker(exchange: FakeExchange) {
	const d = new Dispatcher(pool, exchange, {
		retryDelayMs: 0,
		lookupDelayMs: 0,
	});
	running.push(d);
	await d.start();
	await d.tick();
}

async function status(id: string) {
	const { rows } = await pool.query("SELECT status FROM orders WHERE id = $1", [
		id,
	]);
	return rows[0].status;
}

test("crashed after the exchange got the order: restart finds it by lookup, no resend", async () => {
	const id = await orderStuckMidSend();
	const exchange = new FakeExchange();
	await exchange.send({
		clientOrderId: id,
		symbol: "BBRI",
		qty: 100,
		limitPrice: 1_000,
	});

	await restartWorker(exchange);

	expect(await status(id)).toBe("SENT");
	expect(exchange.sendCalls).toBe(1); // only the send from before the crash
});

test("crashed before the exchange got the order: restart sends it once", async () => {
	const id = await orderStuckMidSend();
	const exchange = new FakeExchange();

	await restartWorker(exchange); // UNKNOWN → not found → ACCEPTED
	await running[0]?.tick(); // → sent

	expect(await status(id)).toBe("SENT");
	expect(exchange.received).toBe(1);
});
