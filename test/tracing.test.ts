import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeExchange } from "../src/exchange/fake.ts";
import { startTracing } from "../src/tracing.ts";
import { createTestPool, resetDb } from "./helpers.ts";

// Vitest runs each test file in its own worker, so this global provider
// doesn't leak into other files.
const exporter = new InMemorySpanExporter();
const provider = startTracing("test", { exporter });
const pool = createTestPool();
const app = buildApp({ pool });

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN = "00f067aa0ba902b7";

beforeEach(async () => {
	await resetDb(pool);
	await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId: "user-1", startingCash: 1_000_000 },
	});
	exporter.reset();
});

afterAll(async () => {
	await app.close();
	await pool.end();
	await provider?.shutdown();
});

function submit() {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: {
			"x-user-id": "user-1",
			"idempotency-key": "k-1",
			traceparent: `00-${TRACE_ID}-${CALLER_SPAN}-01`,
		},
		payload: { symbol: "BBRI", qty: 100, limitPrice: 1_000 },
	});
}

test("POST /orders continues the caller's trace, with the database work as a child span", async () => {
	const res = await submit();
	expect(res.statusCode).toBe(201);

	const spans = exporter.getFinishedSpans();
	const server = spans.find((s) => s.name === "POST /orders");
	const db = spans.find((s) => s.name === "db.accept_order");

	expect(server?.kind).toBe(SpanKind.SERVER);
	expect(server?.spanContext().traceId).toBe(TRACE_ID);
	expect(server?.parentSpanContext?.spanId).toBe(CALLER_SPAN);
	expect(server?.attributes).toMatchObject({
		"http.route": "/orders",
		"http.response.status_code": 201,
		"order.outcome": "created",
	});
	expect(db?.spanContext().traceId).toBe(TRACE_ID);
	expect(db?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId);
});

test("dispatch makes one span per order with the exchange call as a client span; timeouts are errors", async () => {
	await submit();
	const exchange = new FakeExchange({ lostResponseRate: 1 });
	const dispatcher = new Dispatcher(pool, exchange, { lookupDelayMs: 60_000 });
	await dispatcher.start();
	exporter.reset();
	try {
		await dispatcher.tick();
	} finally {
		await dispatcher.stop();
	}

	const spans = exporter.getFinishedSpans();
	const dispatch = spans.find((s) => s.name === "order.dispatch");
	const send = spans.find((s) => s.name === "exchange.send");

	expect(send?.kind).toBe(SpanKind.CLIENT);
	expect(send?.parentSpanContext?.spanId).toBe(dispatch?.spanContext().spanId);
	expect(send?.status.code).toBe(SpanStatusCode.ERROR);
	expect(send?.events.map((e) => e.name)).toContain("exception");
});
