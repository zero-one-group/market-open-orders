import pg from "pg";
import { migrate } from "../src/migrate.ts";
import { createTestPool, TEST_DATABASE_URL } from "./helpers.ts";

// Creates the test database if needed and brings its schema up to date.
export default async function setup(): Promise<void> {
	const url = new URL(TEST_DATABASE_URL);
	const dbName = url.pathname.slice(1);
	url.pathname = "/postgres";

	const admin = new pg.Client({ connectionString: url.toString() });
	await admin.connect();
	try {
		const exists = await admin.query(
			"SELECT 1 FROM pg_database WHERE datname = $1",
			[dbName],
		);
		if (exists.rowCount === 0) {
			await admin.query(`CREATE DATABASE "${dbName}"`);
		}
	} finally {
		await admin.end();
	}

	const pool = createTestPool();
	try {
		await migrate(pool);
	} finally {
		await pool.end();
	}
}
