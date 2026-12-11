import { buildApp } from "./app.ts";
import { createPool } from "./db.ts";
import { startTracing, stopTracing } from "./tracing.ts";

const tracing = startTracing("market-open-orders");

const pool = createPool();
let draining = false;
const app = buildApp({
	pool,
	isDraining: () => draining,
	rateLimit: {
		perSecond: Number(process.env.RATE_LIMIT_PER_SECOND ?? 10),
		burst: Number(process.env.RATE_LIMIT_BURST ?? 20),
	},
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		// Fail /readyz first and give the load balancer time to notice, then
		// stop accepting connections and finish in-flight requests.
		draining = true;
		app.log.info({ signal }, "shutting down");
		const delay = Number(process.env.SHUTDOWN_DELAY_MS ?? 0);
		if (delay > 0) await new Promise((r) => setTimeout(r, delay));
		await app.close();
		await pool.end();
		await stopTracing(tracing); // flush buffered spans
		process.exit(0);
	});
}
