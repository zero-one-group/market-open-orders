import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import {
	Dispatcher,
	type DispatcherOptions,
} from "../src/dispatch/dispatcher.ts";
import { FakeExchange } from "../src/exchange/fake.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });
const running: Dispatcher[] = [];
const FAST: DispatcherOptions = { retryDelayMs: 0, lookupDelayMs: 0 };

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

async function startDispatcher(
	exchange: FakeExchange,
	opts: DispatcherOptions,
) {
	const d = new Dispatcher(pool, exchange, opts);
	running.push(d);
	await d.start();
	return d;
}

async function submit(key: string): Promise<string> {
	const res = await app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
	return res.json().orderId;
}

async function status(id: string) {
	const { rows } = await pool.query(
		"SELECT status, reject_reason FROM orders WHERE id = $1",
		[id],
	);
	return rows[0];
}

async function reserved() {
	const { rows } = await pool.query("SELECT cash_reserved FROM accounts");
	return rows[0].cash_reserved;
}

test("reply lost after the exchange got the order: UNKNOWN keeps the money, lookup finds it, no resend", async () => {
	const exchange = new FakeExchange({ lostResponseRate: 1 });
	const dispatcher = await startDispatcher(exchange, FAST);
	const id = await submit("k-1");

	await dispatcher.tick(); // send times out, then the lookup finds it

	expect(await status(id)).toMatchObject({ status: "SENT" });
	expect(exchange.received).toBe(1);
	expect(exchange.sendCalls).toBe(1); // resolved by lookup, never resent
	expect(await reserved()).toBe("100150");
});

test("request lost before the exchange got it: lookup says not found, the order is sent again", async () => {
	const exchange = new FakeExchange({ lostRequestRate: 1 });
	const dispatcher = await startDispatcher(exchange, FAST);
	const id = await submit("k-1");

	await dispatcher.tick(); // lost → UNKNOWN → not found → back to ACCEPTED
	expect(await status(id)).toMatchObject({ status: "ACCEPTED" });
	expect(await reserved()).toBe("100150");

	exchange.configure({ lostRequestRate: 0 });
	await dispatcher.tick();

	expect(await status(id)).toMatchObject({ status: "SENT" });
	expect(exchange.received).toBe(1);
});

test("never reaches the exchange after max attempts: FAILED and the money is released", async () => {
	const exchange = new FakeExchange({ lostRequestRate: 1 });
	const dispatcher = await startDispatcher(exchange, {
		...FAST,
		maxAttempts: 2,
	});
	const id = await submit("k-1");

	await dispatcher.tick();
	await dispatcher.tick();

	expect(await status(id)).toEqual({
		status: "FAILED",
		reject_reason: "not_received_by_exchange",
	});
	expect(await reserved()).toBe("0");
});

test("lookup itself times out: the order stays UNKNOWN with its money held", async () => {
	const exchange = new FakeExchange({
		lostResponseRate: 1,
		lookupTimeoutRate: 1,
	});
	const dispatcher = await startDispatcher(exchange, FAST);
	const id = await submit("k-1");

	await dispatcher.tick();
	await dispatcher.tick();

	expect(await status(id)).toMatchObject({ status: "UNKNOWN" });
	expect(await reserved()).toBe("100150");
});
