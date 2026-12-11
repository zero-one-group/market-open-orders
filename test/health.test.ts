import { afterAll, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("GET /health reports ok when the database answers", async () => {
	const res = await app.inject({ method: "GET", url: "/health" });

	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({ status: "ok" });
});
