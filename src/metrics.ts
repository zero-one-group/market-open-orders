import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
	Counter,
	collectDefaultMetrics,
	Gauge,
	Histogram,
	Registry,
} from "prom-client";

export type Metrics = {
	registry: Registry;
	ordersSubmitted: Counter<"outcome">;
};

// One registry per app, so tests can build many apps without clashes.
export function createMetrics(pool: pg.Pool): Metrics {
	const registry = new Registry();
	collectDefaultMetrics({ register: registry });

	const ordersSubmitted = new Counter({
		name: "orders_submitted_total",
		help: "Order submissions by outcome (accepted, rejected, replayed, key_reused)",
		labelNames: ["outcome"] as const,
		registers: [registry],
	});

	// Read from the database on scrape, so it covers the worker too:
	// ACCEPTED is the queue waiting to be sent, UNKNOWN is waiting on lookups.
	new Gauge({
		name: "orders_by_status",
		help: "Current number of orders in each status",
		labelNames: ["status"] as const,
		registers: [registry],
		async collect() {
			const { rows } = await pool.query<{ status: string; n: string }>(
				"SELECT status, count(*) AS n FROM orders GROUP BY status",
			);
			this.reset();
			for (const r of rows) this.set({ status: r.status }, Number(r.n));
		},
	});

	return { registry, ordersSubmitted };
}

export function registerMetrics(app: FastifyInstance, metrics: Metrics): void {
	const duration = new Histogram({
		name: "http_request_duration_seconds",
		help: "HTTP request latency",
		labelNames: ["method", "route", "status_code"] as const,
		buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
		registers: [metrics.registry],
	});

	app.addHook("onResponse", async (req, reply) => {
		duration.observe(
			{
				method: req.method,
				// The route pattern, not the URL, so order IDs don't explode labels.
				route: req.routeOptions.url ?? "unmatched",
				status_code: String(reply.statusCode),
			},
			reply.elapsedTime / 1_000,
		);
	});

	app.get("/metrics", async (_req, reply) => {
		reply.header("content-type", metrics.registry.contentType);
		return metrics.registry.metrics();
	});
}
