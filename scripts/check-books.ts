// Prints accounts whose money doesn't add up. Exit code 1 if any.
import { findInconsistentAccounts } from "../src/consistency.ts";
import { createPool } from "../src/db.ts";

const pool = createPool();
try {
	const problems = await findInconsistentAccounts(pool);
	for (const p of problems) console.log(JSON.stringify(p));
	console.log(
		problems.length === 0 ? "books balance" : `${problems.length} problem(s)`,
	);
	process.exitCode = problems.length === 0 ? 0 : 1;
} finally {
	await pool.end();
}
