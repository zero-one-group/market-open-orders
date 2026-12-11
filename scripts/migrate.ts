import { createPool } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";

const pool = createPool();
try {
	const applied = await migrate(pool);
	console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
} finally {
	await pool.end();
}
