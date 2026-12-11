import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { registerAccountRoutes } from "./intake/accounts.ts";
import { registerOrderRoutes } from "./intake/orders.ts";

export type AppDeps = { pool: pg.Pool };

export function buildApp(deps: AppDeps): FastifyInstance {
	const app = Fastify({ logger: process.env.LOG_LEVEL !== "silent" });

	app.get("/health", async () => {
		await deps.pool.query("SELECT 1");
		return { status: "ok" };
	});

	registerAccountRoutes(app, deps.pool);
	registerOrderRoutes(app, deps.pool);

	return app;
}
