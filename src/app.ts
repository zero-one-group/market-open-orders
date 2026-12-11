import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { isDatabaseUnavailable, RETRY_AFTER_SECONDS } from "./errors.ts";
import { registerAccountRoutes } from "./intake/accounts.ts";
import { registerOrderRoutes } from "./intake/orders.ts";
import {
	type RateLimitOptions,
	registerUserRateLimit,
} from "./intake/rate-limit.ts";
import { createMetrics, registerMetrics } from "./metrics.ts";
import { registerHoldingAreaRoutes } from "./ops/holding-area.ts";

export type AppDeps = {
	pool: pg.Pool;
	/** Per-user request limit; off unless given (the server turns it on). */
	rateLimit?: RateLimitOptions;
};

export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({
		logger: process.env.LOG_LEVEL !== "silent",
		ajv: {
			customOptions: {
				// Fastify's default silently deletes properties the schema doesn't
				// allow. For orders that turned side=SELL into a buy: refuse instead.
				removeAdditional: false,
				// Fastify's default converts types ("100" → 100, true → 1, [100] →
				// 100, null → 0). Money input must arrive as the type it claims.
				coerceTypes: false,
			},
		},
	});

	// Database trouble is a 503 the client can retry, with a body that says
	// nothing about our infrastructure. Everything else goes to Fastify's
	// default handler (validation errors stay 400 with their messages).
	app.setErrorHandler((err, req, reply) => {
		if (isDatabaseUnavailable(err)) {
			req.log.warn({ err }, "database unavailable");
			return reply
				.code(503)
				.header("retry-after", String(RETRY_AFTER_SECONDS))
				.send({ error: "service_unavailable" });
		}
		throw err;
	});

	app.get("/health", async () => {
		await deps.pool.query("SELECT 1");
		return { status: "ok" };
	});

	const metrics = createMetrics(deps.pool);
	registerMetrics(app, metrics);

	if (deps.rateLimit) registerUserRateLimit(app, deps.rateLimit);

	registerAccountRoutes(app, deps.pool);
	registerOrderRoutes(app, deps.pool, metrics);
	registerHoldingAreaRoutes(app, deps.pool);

	return app;
}
