// Dispatch worker process. Hosts the fake exchange (the only thing that
// talks to it), so the exchange's state lives here.
import { createPool } from "./db.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import { FakeExchange } from "./exchange/fake.ts";
import { createLogger } from "./logger.ts";
import { startTracing, stopTracing } from "./tracing.ts";

const tracing = startTracing("market-open-orders-worker");

function envNumber(name: string, fallback: number): number {
	const raw = process.env[name];
	return raw === undefined ? fallback : Number(raw);
}

// A separate small pool, so dispatch can't starve the API (ADR 0001).
const logger = createLogger(undefined, "market-open-orders-worker");
const pool = createPool(undefined, envNumber("WORKER_DB_POOL_SIZE", 4), logger);
const exchange = new FakeExchange({
	latencyMs: envNumber("EXCHANGE_LATENCY_MS", 20),
	rejectRate: envNumber("EXCHANGE_REJECT_RATE", 0.02),
	lostRequestRate: envNumber("EXCHANGE_LOST_REQUEST_RATE", 0.005),
	lostResponseRate: envNumber("EXCHANGE_LOST_RESPONSE_RATE", 0.005),
	lookupTimeoutRate: envNumber("EXCHANGE_LOOKUP_TIMEOUT_RATE", 0.01),
	fillAfterMs: envNumber("EXCHANGE_FILL_AFTER_MS", 2_000),
	priceImprovementBps: envNumber("EXCHANGE_PRICE_IMPROVEMENT_BPS", 20),
});
const dispatcher = new Dispatcher(pool, exchange, {
	batchSize: envNumber("DISPATCH_BATCH_SIZE", 50),
	sendsPerSecond: envNumber("DISPATCH_SENDS_PER_SECOND", 200),
	pollMs: envNumber("DISPATCH_POLL_MS", 100),
});

await dispatcher.start();
logger.info("dispatch worker started");
dispatcher.run((err) => logger.error({ err }, "dispatch tick failed"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		logger.info({ signal }, "dispatch worker stopping");
		await dispatcher.stop();
		await pool.end();
		await stopTracing(tracing); // flush buffered spans
		process.exit(0);
	});
}
