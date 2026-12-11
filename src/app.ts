import Fastify, {
	type FastifyBaseLogger,
	type FastifyInstance,
	LogController,
} from "fastify";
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
import { pendingMigrations } from "./migrate.ts";
import { registerHoldingAreaRoutes } from "./ops/holding-area.ts";
import { registerTracing } from "./tracing.ts";

export type AppDeps = {
	pool: pg.Pool;
	/** Per-user request limit; off unless given (the server turns it on). */
	rateLimit?: RateLimitOptions;
	/** Defaults to JSON logs on stdout. */
	logger?: Logger;
	/** True once shutdown has begun: /readyz fails so traffic moves away. */
	isDraining?: () => boolean;
};

export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({
		// Typed as Fastify's base logger so the app keeps its default type.
		loggerInstance: (deps.logger ?? createLogger()) as FastifyBaseLogger,
		// Every log line for a request carries its ID, as "requestId".
		logController: new LogController({ requestIdLogLabel: "requestId" }),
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

	registerTracing(app);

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

	// Liveness: the process is up and serving. No database call, so a
	// database outage doesn't get every API process restarted at once.
	app.get("/healthz", async () => ({ status: "ok" }));

	// Readiness: safe to send traffic here. Fails while shutting down, when
	// the database can't be reached, or when the schema is behind the code.
	app.get("/readyz", async (req, reply) => {
		if (deps.isDraining?.()) {
			return reply.code(503).send({ status: "not_ready", reason: "draining" });
		}
		let pending: string[];
		try {
			pending = await pendingMigrations(deps.pool);
		} catch (err) {
			req.log.warn({ err }, "readiness: database unavailable");
			return reply
				.code(503)
				.send({ status: "not_ready", reason: "database_unavailable" });
		}
		if (pending.length > 0) {
			return reply
				.code(503)
				.send({ status: "not_ready", reason: "migrations_pending", pending });
		}
		return { status: "ready" };
	});

	// Kept for existing clients: database reachability only.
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
