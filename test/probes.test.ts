import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { createPool } from "../src/db.ts";
import { pendingMigrations } from "../src/migrate.ts";
import { createTestPool, TEST_DATABASE_URL } from "./helpers.ts";

const pool = createTestPool();
let draining = false;
const app = buildApp({ pool, isDraining: () => draining });

afterAll(async () => {
	await app.close();
	await pool.end();
});

test("/healthz and /readyz are 200 when the process is up and the schema is current", async () => {
	expect((await app.inject("/healthz")).json()).toEqual({ status: "ok" });
	const ready = await app.inject("/readyz");
	expect(ready.statusCode).toBe(200);
	expect(ready.json()).toEqual({ status: "ready" });
});

test("/readyz fails while draining; /healthz stays up", async () => {
	draining = true;
	try {
		const ready = await app.inject("/readyz");
		expect(ready.statusCode).toBe(503);
		expect(ready.json()).toEqual({ status: "not_ready", reason: "draining" });
		expect((await app.inject("/healthz")).statusCode).toBe(200);
	} finally {
		draining = false;
	}
});

test("database down: /readyz is 503 without details, /healthz stays 200", async () => {
	const url = new URL(TEST_DATABASE_URL);
	url.port = "1";
	const down = createPool(url.toString());
	const downApp = buildApp({ pool: down });
	try {
		const ready = await downApp.inject("/readyz");
		expect(ready.statusCode).toBe(503);
		expect(ready.json()).toEqual({
			status: "not_ready",
			reason: "database_unavailable",
		});
		expect((await downApp.inject("/healthz")).statusCode).toBe(200);
	} finally {
		await downApp.close();
		await down.end();
	}
});

test("a migration the database hasn't applied is reported as pending", async () => {
	const dir = await mkdtemp(join(tmpdir(), "migrations-"));
	const real = await readdir(join(import.meta.dirname, "..", "migrations"));
	for (const f of real) await writeFile(join(dir, f), "");
	await writeFile(join(dir, "9999_from_the_future.sql"), "");

	expect(await pendingMigrations(pool, dir)).toEqual([
		"9999_from_the_future.sql",
	]);
});
