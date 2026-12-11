import pg from "pg";
import type { Logger } from "pino";
import { createLogger } from "./logger.ts";

export const DEFAULT_DATABASE_URL = "postgres://app:app@127.0.0.1:55433/orders";

export function databaseUrl(): string {
	return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

function envMs(name: string, fallback: number): number {
	const raw = process.env[name];
	return raw === undefined ? fallback : Number(raw);
}

export function createPool(
	connectionString = databaseUrl(),
	max = 10,
	logger: Logger = createLogger(),
): pg.Pool {
	const pool = new pg.Pool({
		connectionString,
		max,
		// Without a limit, a database that accepts TCP but never answers (or a
		// pool with no free connection) makes requests wait forever. This caps
		// both: opening a connection and waiting for one from the pool.
		connectionTimeoutMillis: envMs("DB_CONNECT_TIMEOUT_MS", 1_000),
		// Server-side limits, so a stuck transaction holding an account row
		// can't make every order for that account wait forever. lock_timeout
		// fails lock waits fast; statement_timeout is the backstop for the rest.
		lock_timeout: envMs("DB_LOCK_TIMEOUT_MS", 1_000),
		statement_timeout: envMs("DB_STATEMENT_TIMEOUT_MS", 2_000),
	});
	// pg emits 'error' when the database drops an idle pooled connection
	// (restart, failover, admin kill). With no listener, Node treats it as an
	// unhandled error and exits. The pool already discards the dead client.
	pool.on("error", (err) => {
		logger.warn(
			{ code: (err as { code?: string }).code },
			"idle database connection lost",
		);
	});
	return pool;
}

// Runs `fn` inside one transaction on one connection; rolls back on error.
export async function withTransaction<T>(
	pool: pg.Pool,
	fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
	const client = await pool.connect();
	// While checked out, the pool's own 'error' listener is detached. If the
	// connection dies mid-transaction, pg emits 'error' on the client too;
	// without a listener that is an uncaught exception. The failing query
	// already rejects, so here we only remember that the connection is broken.
	let broken: Error | undefined;
	const onError = (err: Error) => {
		broken = err;
	};
	client.on("error", onError);
	try {
		await client.query("BEGIN");
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (err) {
		// A failed ROLLBACK on a dead connection must not hide the real error.
		await client.query("ROLLBACK").catch((rollbackErr: Error) => {
			broken ??= rollbackErr;
		});
		throw err;
	} finally {
		client.off("error", onError);
		// Passing the error makes the pool destroy the connection, not reuse it.
		client.release(broken);
	}
}
