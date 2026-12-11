import { expect, test } from "vitest";
import { ExchangeTimeout } from "../src/exchange/exchange.ts";
import { FakeExchange } from "../src/exchange/fake.ts";

const ORDER = {
	clientOrderId: "1",
	symbol: "BBRI",
	qty: 100,
	limitPrice: 1_000,
};

test("fake exchange accepts an order once, ignores a repeat, and fills it", async () => {
	let now = 0;
	const exchange = new FakeExchange({ fillAfterMs: 100, now: () => now });

	expect(await exchange.send(ORDER)).toEqual({ kind: "accepted" });
	expect(await exchange.send(ORDER)).toEqual({ kind: "accepted" }); // repeat
	expect(exchange.received).toBe(1);
	expect(await exchange.lookup("1")).toEqual({ kind: "open" });

	now = 100;
	expect(await exchange.lookup("1")).toEqual({
		kind: "filled",
		fillPrice: 1_000,
	});
	expect(await exchange.lookup("unknown")).toEqual({ kind: "not_found" });
});

test("fake exchange can lose the response after receiving the order", async () => {
	const exchange = new FakeExchange({ lostResponseRate: 1 });

	await expect(exchange.send(ORDER)).rejects.toBeInstanceOf(ExchangeTimeout);
	expect(exchange.received).toBe(1); // it has the order anyway
});
