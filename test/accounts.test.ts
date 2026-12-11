import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestPool, resetDb } from "./helpers.ts";

const pool = createTestPool();
const app = buildApp({ pool });

beforeEach(() => resetDb(pool));

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("POST /accounts opens an account with all starting cash available", async () => {
	const res = await app.inject({
		method: "POST",
		url: "/accounts",
		payload: { userId: "user-1", startingCash: 1_000_000 },
	});

	expect(res.statusCode).toBe(201);
	expect(res.json()).toEqual({
		userId: "user-1",
		cashAvailable: 1_000_000,
		cashReserved: 0,
		cashSpent: 0,
	});
});
