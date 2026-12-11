import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "migrations");

async function migrationFiles(dir: string): Promise<string[]> {
	return (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
}

// Migrations this code expects but the database hasn't applied yet. A
// process should not take traffic until this is empty.
export async function pendingMigrations(
	pool: pg.Pool,
	dir = MIGRATIONS_DIR,
): Promise<string[]> {
	const { rows } = await pool.query<{ name: string }>(
		`SELECT name FROM schema_migrations`,
	);
	const applied = new Set(rows.map((r) => r.name));
	return (await migrationFiles(dir)).filter((f) => !applied.has(f));
}

// Applies numbered .sql files in order, each in its own transaction,
// and records them so they run once.
export async function migrate(pool: pg.Pool): Promise<string[]> {
	await pool.query(
		`CREATE TABLE IF NOT EXISTS schema_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`,
	);

	const files = await migrationFiles(MIGRATIONS_DIR);
	const applied: string[] = [];

	for (const name of files) {
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			// Serialize concurrent runners (e.g. parallel test setups).
			await client.query("SELECT pg_advisory_xact_lock(4242)");
			const done = await client.query(
				"SELECT 1 FROM schema_migrations WHERE name = $1",
				[name],
			);
			if (done.rowCount === 0) {
				const sql = await readFile(join(MIGRATIONS_DIR, name), "utf8");
				await client.query(sql);
				await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
					name,
				]);
				applied.push(name);
			}
			await client.query("COMMIT");
		} catch (err) {
			await client.query("ROLLBACK");
			throw err;
		} finally {
			client.release();
		}
	}
	return applied;
}
