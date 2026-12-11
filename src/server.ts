import { buildApp } from "./app.ts";
import { createPool } from "./db.ts";

const pool = createPool();
const app = buildApp({ pool });

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "127.0.0.1" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		await app.close();
		await pool.end();
		process.exit(0);
	});
}
