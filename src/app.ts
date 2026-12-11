import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import type pg from "pg";
import type { Logger } from "pino";
import { isDatabaseUnavailable, RETRY_AFTER_SECONDS } from "./errors.ts";
import { registerAccountRoutes } from "./intake/accounts.ts";
import { registerOrderRoutes } from "./intake/orders.ts";
import {
	type RateLimitOptions,
	registerUserRateLimit,
} from "./intake/rate-limit.ts";
import { createLogger, requestIdFrom } from "./logger.ts";
import { createMetrics, registerMetrics } from "./metrics.ts";
import { registerHoldingAreaRoutes } from "./ops/holding-area.ts";

export type AppDeps = {
	pool: pg.Pool;
	/** Per-user request limit; off unless given (the server turns it on). */
	rateLimit?: RateLimitOptions;
	/** Defaults to JSON logs on stdout. */
	logger?: Logger;
};

export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({
		// Typed as Fastify's base logger so the app keeps its default type.
		loggerInstance: (deps.logger ?? createLogger()) as FastifyBaseLogger,
		// Every log line for a request carries its ID, as "requestId".
		requestIdLogLabel: "requestId",
		genReqId: (req) => requestIdFrom(req.headers["x-request-id"]),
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

	// Hand the ID back, so a client or a support ticket can quote it.
	app.addHook("onRequest", async (req, reply) => {
		reply.header("x-request-id", req.id);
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
