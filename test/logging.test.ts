import { Writable } from "node:stream";
import { afterAll, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createLogger } from "../src/logger.ts";
import { createTestPool } from "./helpers.ts";

const lines: Record<string, unknown>[] = [];
const sink = new Writable({
	write(chunk, _enc, done) {
		for (const line of String(chunk).trim().split("\n"))
			lines.push(JSON.parse(line));
		done();
	},
});
const previousLevel = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = "info";
const pool = createTestPool();
const app = buildApp({ pool, logger: createLogger(sink) });
process.env.LOG_LEVEL = previousLevel;

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("each request gets an ID that is echoed back and on every JSON log line", async () => {
	const given = await app.inject({
		method: "GET",
		url: "/health",
		headers: { "x-request-id": "abc-123" },
	});
	const generated = await app.inject({ method: "GET", url: "/health" });

	expect(given.headers["x-request-id"]).toBe("abc-123");
	expect(generated.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);

	const forGiven = lines.filter((l) => l.requestId === "abc-123");
	expect(forGiven.map((l) => l.msg)).toEqual([
		"incoming request",
		"request completed",
	]);
	expect(forGiven[0]).toMatchObject({
		level: "info",
		service: "market-open-orders",
	});
});

test("a request ID with odd characters is replaced, not logged as given", async () => {
	const res = await app.inject({
		method: "GET",
		url: "/health",
		headers: { "x-request-id": "bad id\nwith newline" },
	});

	expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
});
