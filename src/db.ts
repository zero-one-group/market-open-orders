import pg from "pg";

export const DEFAULT_DATABASE_URL = "postgres://app:app@127.0.0.1:55433/orders";

export function databaseUrl(): string {
	return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function createPool(
	connectionString = databaseUrl(),
	max = 10,
): pg.Pool {
	const pool = new pg.Pool({ connectionString, max });
	// pg emits 'error' when the database drops an idle pooled connection
	// (restart, failover, admin kill). With no listener, Node treats it as an
	// unhandled error and exits. The pool already discards the dead client.
	pool.on("error", (err) => {
		console.error(
			JSON.stringify({
				level: "warn",
				msg: "idle database connection lost",
				code: (err as { code?: string }).code,
			}),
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
