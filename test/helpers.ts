import type pg from "pg";
import { createPool } from "../src/db.ts";

export const TEST_DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://app:app@127.0.0.1:55433/orders_test";

export function createTestPool(max = 20) {
	return createPool(TEST_DATABASE_URL, max);
}

// Empties every application table; schema_migrations is kept.
export async function resetDb(pool: pg.Pool): Promise<void> {
	const { rows } = await pool.query<{ tablename: string }>(
		`SELECT tablename FROM pg_tables
		 WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
	);
	if (rows.length === 0) return;
	const tables = rows.map((r) => `"${r.tablename}"`).join(", ");
	await pool.query(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}
