// One command for a local run: database up, schema migrated, API and
// dispatch worker started. Ctrl-C stops both. Reads .env if present
// (see .env.example).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPool } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";

const root = join(import.meta.dirname, "..");

function step(msg: string) {
	console.log(`\n▶ ${msg}`);
}

step("starting PostgreSQL (docker compose)");
const db = spawnSync("docker", ["compose", "up", "-d", "--wait", "db"], {
	cwd: root,
	stdio: "inherit",
});
if (db.status !== 0) {
	console.error("could not start the database; is Docker running?");
	process.exit(1);
}

step("applying migrations");
const pool = createPool();
try {
	const applied = await migrate(pool);
	console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
} finally {
	await pool.end();
}

step("starting API and dispatch worker (Ctrl-C to stop)");
const children: ChildProcess[] = ["src/server.ts", "src/worker.ts"].map(
	(file) =>
		// Children inherit this process's env, .env values included.
		spawn(process.execPath, [file], { cwd: root, stdio: "inherit" }),
);

let stopping = false;
function stopAll(code: number) {
	if (stopping) return;
	stopping = true;
	for (const child of children) {
		if (child.exitCode === null) child.kill("SIGTERM");
	}
	process.exitCode = code;
}

for (const child of children) {
	// If either one dies, stop the other: half a system is worse than none.
	child.on("exit", (code) => stopAll(code ?? 1));
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => stopAll(0));
}
