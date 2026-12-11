import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { registerAccountRoutes } from "./intake/accounts.ts";
import { registerOrderRoutes } from "./intake/orders.ts";

export type AppDeps = { pool: pg.Pool };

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

	app.get("/health", async () => {
		await deps.pool.query("SELECT 1");
		return { status: "ok" };
	});

	registerAccountRoutes(app, deps.pool);
	registerOrderRoutes(app, deps.pool);

	return app;
}
