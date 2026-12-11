import type { FastifyInstance } from "fastify";
import type pg from "pg";

// Orders a person should look at (ADR 0001, "Holding area"):
//  - FAILED: never reached the exchange after every retry (money released)
//  - UNKNOWN for too long: the exchange can't tell us (money still held)
//  - SENT with an error: e.g. the exchange no longer knows a sent order
const querySchema = {
	querystring: {
		type: "object",
		additionalProperties: false,
		properties: {
			unknownOlderThanSeconds: {
				type: "string",
				pattern: "^[0-9]{1,6}$",
			},
		},
	},
} as const;

export function registerHoldingAreaRoutes(
	app: FastifyInstance,
	pool: pg.Pool,
): void {
	app.get<{ Querystring: { unknownOlderThanSeconds?: string } }>(
		"/ops/holding-area",
		{ schema: querySchema },
		async (req) => {
			const olderThan = Number(req.query.unknownOlderThanSeconds ?? "60");
			const { rows } = await pool.query(
				`SELECT id AS "orderId", user_id AS "userId", status, symbol,
				        reserved_amount::text AS "reservedAmount", attempts,
				        reject_reason AS "rejectReason", last_error AS "lastError",
				        updated_at AS "updatedAt"
				 FROM orders
				 WHERE status = 'FAILED'
				    OR (status = 'UNKNOWN'
				        AND updated_at < now() - $1 * interval '1 second')
				    OR (status = 'SENT' AND last_error IS NOT NULL)
				 ORDER BY updated_at
				 LIMIT 200`,
				[olderThan],
			);
			return { orders: rows };
		},
	);
}
