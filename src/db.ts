import pg from "pg";

export const DEFAULT_DATABASE_URL = "postgres://app:app@127.0.0.1:55433/orders";

export function databaseUrl(): string {
	return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function createPool(
	connectionString = databaseUrl(),
	max = 10,
): pg.Pool {
	return new pg.Pool({ connectionString, max });
}

// Runs `fn` inside one transaction on one connection; rolls back on error.
export async function withTransaction<T>(
	pool: pg.Pool,
	fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (err) {
		await client.query("ROLLBACK");
		throw err;
	} finally {
		client.release();
	}
}
