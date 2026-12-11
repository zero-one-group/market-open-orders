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
