// Break-it pass, group 4: the database misbehaving. ADR 0001 says: if
// PostgreSQL is down, return 503 and acknowledge nothing; shed load with 503
// + Retry-After rather than hanging. The BRIEF wants an answer well inside a
// second; these tests allow 3 s before calling it a hang.
//
// Exchange timeouts are not here: the exchange is built in slices 7–11.
import { spawnSync } from "node:child_process";
import net from "node:net";
import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../../src/app.ts";
import { createPool } from "../../src/db.ts";
import { createTestPool, resetDb, TEST_DATABASE_URL } from "../helpers.ts";

const HANG_BUDGET_MS = 3_000;

const pool = createTestPool();

beforeEach(async () => {
	await resetDb(pool);
	await pool.query(
		`INSERT INTO accounts (user_id, starting_cash, cash_available)
		 VALUES ('user-1', 1000000, 1000000)`,
	);
});

afterAll(() => pool.end());

const ORDER = { symbol: "BBRI", qty: 100, limitPrice: 1_000 };

function submitTo(app: ReturnType<typeof buildApp>, key: string) {
	return app.inject({
		method: "POST",
		url: "/orders",
		headers: { "x-user-id": "user-1", "idempotency-key": key },
		payload: ORDER,
	});
}

// Resolves with the result, or "hung" if it takes longer than `ms`.
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<"hung">((resolve) => {
		timer = setTimeout(() => resolve("hung"), ms);
	});
	try {
		return await Promise.race([promise, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

function urlWith(overrides: { port?: number; appName?: string }) {
	const url = new URL(TEST_DATABASE_URL);
	if (overrides.port !== undefined) url.port = String(overrides.port);
	if (overrides.appName)
		url.searchParams.set("application_name", overrides.appName);
	return url.toString();
}

test("database refusing connections: POST /orders is 503 with Retry-After", async () => {
	const down = createPool(urlWith({ port: 1 }));
	const app = buildApp({ pool: down });
	try {
		const res = await submitTo(app, "k-1");

		expect(res.statusCode).toBe(503);
		expect(res.headers["retry-after"]).toBeDefined();
	} finally {
		await app.close();
		await down.end();
	}
});

test("database refusing connections: the error body does not leak internals", async () => {
	const down = createPool(urlWith({ port: 1 }));
	const app = buildApp({ pool: down });
	try {
		const res = await submitTo(app, "k-1");

		expect(res.body).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|:1\b|postgres/i);
	} finally {
		await app.close();
		await down.end();
	}
});

test("database refusing connections: /health reports 503, not 500", async () => {
	const down = createPool(urlWith({ port: 1 }));
	const app = buildApp({ pool: down });
	try {
		const res = await app.inject({ method: "GET", url: "/health" });

		expect(res.statusCode).toBe(503);
	} finally {
		await app.close();
		await down.end();
	}
});

test("database that accepts TCP but never answers: POST /orders fails fast with 503", async () => {
	const sockets = new Set<net.Socket>();
	const blackhole = net.createServer((s) => sockets.add(s));
	await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", r));
	const port = (blackhole.address() as net.AddressInfo).port;

	const hanging = createPool(urlWith({ port }));
	const app = buildApp({ pool: hanging });
	const pending = submitTo(app, "k-1");
	try {
		const res = await within(pending, HANG_BUDGET_MS);

		expect(res).not.toBe("hung");
		expect(res === "hung" ? undefined : res.statusCode).toBe(503);
	} finally {
		for (const s of sockets) s.destroy();
		await pending.catch(() => undefined);
		blackhole.close();
		await app.close();
		await hanging.end().catch(() => undefined);
	}
}, 15_000);

test("a stuck transaction holding the account row: POST /orders fails fast with 503", async () => {
	const app = buildApp({ pool });
	const locker = await pool.connect();
	await locker.query("BEGIN");
	await locker.query(
		"SELECT 1 FROM accounts WHERE user_id = 'user-1' FOR UPDATE",
	);

	const pending = submitTo(app, "k-1");
	try {
		const res = await within(pending, HANG_BUDGET_MS);

		expect(res).not.toBe("hung");
		expect(res === "hung" ? undefined : res.statusCode).toBe(503);
	} finally {
		await locker.query("ROLLBACK");
		locker.release();
		await pending.catch(() => undefined);
		await app.close();
	}
}, 15_000);

test("connection killed mid-request: that request is 503 and the next one works", async () => {
	const appName = "breakit-kill";
	const onePool = createPool(urlWith({ appName }), 1);
	const app = buildApp({ pool: onePool });

	const locker = await pool.connect();
	await locker.query("BEGIN");
	await locker.query(
		"SELECT 1 FROM accounts WHERE user_id = 'user-1' FOR UPDATE",
	);
	const pending = submitTo(app, "k-1");
	try {
		// Wait until the request is blocked on the lock, then kill its connection.
		for (let i = 0; i < 100; i++) {
			const { rowCount } = await pool.query(
				`SELECT 1 FROM pg_stat_activity
				 WHERE application_name = $1 AND wait_event_type = 'Lock'`,
				[appName],
			);
			if (rowCount) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		await pool.query(
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
			[appName],
		);
		await locker.query("ROLLBACK");
		locker.release();

		const killed = await pending;
		expect(killed.statusCode).toBe(503);

		const next = await within(submitTo(app, "k-2"), HANG_BUDGET_MS);
		expect(next === "hung" ? "hung" : next.statusCode).toBe(201);
	} finally {
		await pending.catch(() => undefined);
		await app.close();
		await onePool.end().catch(() => undefined);
	}
}, 15_000);

test("database drops an idle pooled connection: the process survives and the next query works", () => {
	// Runs in a child process: a crash there is the real failure, and it must
	// not take the test runner down with it.
	const dbModule = new URL("../../src/db.ts", import.meta.url).href;
	const script = `
		import { createPool } from ${JSON.stringify(dbModule)};
		const url = new URL(${JSON.stringify(TEST_DATABASE_URL)});
		url.searchParams.set("application_name", "breakit-idle");
		const pool = createPool(url.toString(), 1);
		const admin = createPool(${JSON.stringify(TEST_DATABASE_URL)}, 1);
		await pool.query("SELECT 1");
		await admin.query(
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'breakit-idle'",
		);
		await new Promise((r) => setTimeout(r, 300));
		const { rows } = await pool.query("SELECT 1 AS ok");
		console.log("next query:", rows[0].ok);
		await admin.end();
		await pool.end();
	`;
	const child = spawnSync(
		process.execPath,
		["--input-type=module", "-e", script],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);

	expect(child.stderr).not.toMatch(/Unhandled 'error' event/);
	expect(child.status).toBe(0);
	expect(child.stdout).toContain("next query: 1");
}, 15_000);
