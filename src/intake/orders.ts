import { createHash } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { withTransaction } from "../db.ts";
import { buyFeeBps, reserveAmountFor } from "../fees.ts";
import type { Metrics } from "../metrics.ts";
import { MAX_RUPIAH, rupiahFromDb } from "../money.ts";
import { inSpan } from "../tracing.ts";

export type OrderView = {
	orderId: string;
	status: string;
	symbol: string;
	qty: number;
	limitPrice: number;
	reservedAmount: number;
	rejectReason: string | null;
	/** Set once FILLED: the price paid and the total cost including fee. */
	fillPrice: number | null;
	fillCost: number | null;
};

type OrderRow = {
	id: string;
	status: string;
	symbol: string;
	qty: string;
	limit_price: string;
	reserved_amount: string;
	reject_reason: string | null;
	fill_price: string | null;
	fill_cost: string | null;
};

const ORDER_COLUMNS =
	"id, status, symbol, qty, limit_price, reserved_amount, reject_reason, fill_price, fill_cost";

export function toOrderView(row: OrderRow): OrderView {
	return {
		orderId: row.id,
		status: row.status,
		symbol: row.symbol,
		qty: rupiahFromDb(row.qty),
		limitPrice: rupiahFromDb(row.limit_price),
		reservedAmount: rupiahFromDb(row.reserved_amount),
		rejectReason: row.reject_reason,
		fillPrice: row.fill_price === null ? null : rupiahFromDb(row.fill_price),
		fillCost: row.fill_cost === null ? null : rupiahFromDb(row.fill_cost),
	};
}

type SubmitBody = { symbol: string; qty: number; limitPrice: number };
type SubmitHeaders = { "x-user-id": string; "idempotency-key": string };

const submitOrderSchema = {
	headers: {
		type: "object",
		required: ["x-user-id", "idempotency-key"],
		properties: {
			// No real login in the BRIEF: the caller says who they are.
			"x-user-id": { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
			"idempotency-key": {
				type: "string",
				pattern: "^[A-Za-z0-9_-]{1,128}$",
			},
		},
	},
	body: {
		type: "object",
		required: ["symbol", "qty", "limitPrice"],
		additionalProperties: false,
		properties: {
			symbol: { type: "string", pattern: "^[A-Z0-9]{1,12}$" },
			qty: { type: "integer", minimum: 1, maximum: MAX_RUPIAH },
			limitPrice: { type: "integer", minimum: 1, maximum: MAX_RUPIAH },
		},
	},
} as const;

function pgErrorCode(err: unknown): string | undefined {
	return typeof err === "object" && err !== null && "code" in err
		? String(err.code)
		: undefined;
}

class AccountNotFound extends Error {}

const getOrderSchema = {
	headers: {
		type: "object",
		required: ["x-user-id"],
		properties: {
			"x-user-id": { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
		},
	},
	params: {
		type: "object",
		required: ["orderId"],
		properties: { orderId: { type: "string", pattern: "^[1-9][0-9]{0,17}$" } },
	},
} as const;

// Same order body → same hash. Field order is fixed so key order in the
// client's JSON doesn't matter.
export function requestHash(body: SubmitBody): string {
	const canonical = JSON.stringify([body.symbol, body.qty, body.limitPrice]);
	return createHash("sha256").update(canonical).digest("hex");
}

type SubmitOutcome =
	| { kind: "created"; row: OrderRow }
	| { kind: "replayed"; row: OrderRow }
	| { kind: "key_reused" };

export function registerOrderRoutes(
	app: FastifyInstance,
	pool: pg.Pool,
	metrics?: Metrics,
): void {
	app.post<{ Body: SubmitBody; Headers: SubmitHeaders }>(
		"/orders",
		{ schema: submitOrderSchema },
		async (req, reply) => {
			const userId = req.headers["x-user-id"];
			const idempotencyKey = req.headers["idempotency-key"];
			const { symbol, qty, limitPrice } = req.body;

			const amount = reserveAmountFor(qty, limitPrice, buyFeeBps());
			if (amount > BigInt(MAX_RUPIAH)) {
				return reply.code(400).send({ error: "amount_too_large" });
			}

			const hash = requestHash(req.body);

			try {
				const outcome = await inSpan("db.accept_order", {}, () =>
					withTransaction(pool, async (client): Promise<SubmitOutcome> => {
						// 1. Store the order, unless this key was already used
						// (ADR 0001, "Acceptance"). If another request with the same key
						// is in flight, PostgreSQL makes this insert wait for it.
						let inserted: pg.QueryResult<{ id: string }>;
						try {
							inserted = await client.query<{ id: string }>(
								`INSERT INTO orders (user_id, idempotency_key, request_hash,
								   symbol, qty, limit_price, reserved_amount, status)
								 VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACCEPTED')
								 ON CONFLICT (user_id, idempotency_key) DO NOTHING
								 RETURNING id`,
								[userId, idempotencyKey, hash, symbol, qty, limitPrice, amount],
							);
						} catch (err) {
							if (pgErrorCode(err) === "23503") throw new AccountNotFound();
							throw err;
						}

						const orderId = inserted.rows[0]?.id;
						if (orderId === undefined) {
							// Key already used: return the stored result, never redo it.
							const existing = await client.query<
								OrderRow & { request_hash: string }
							>(
								`SELECT ${ORDER_COLUMNS}, request_hash FROM orders
								 WHERE user_id = $1 AND idempotency_key = $2`,
								[userId, idempotencyKey],
							);
							const row = existing.rows[0];
							if (!row) throw new Error("conflicting order not found");
							if (row.request_hash !== hash) return { kind: "key_reused" };
							return { kind: "replayed", row };
						}

						// 2. Reserve. The row lock plus PostgreSQL re-checking the WHERE
						// after the lock means a concurrent order sees the new balance.
						const reserved = await client.query(
							`UPDATE accounts
							 SET cash_available = cash_available - $2,
							     cash_reserved  = cash_reserved  + $2,
							     updated_at     = now()
							 WHERE user_id = $1 AND cash_available >= $2`,
							[userId, amount],
						);

						// 3. Not enough money: keep the order, as REJECTED, so a retry
						// gets the same answer.
						if (reserved.rowCount === 0) {
							await client.query(
								`UPDATE orders
								 SET status = 'REJECTED', reject_reason = 'insufficient_funds',
								     updated_at = now()
								 WHERE id = $1`,
								[orderId],
							);
						}

						const result = await client.query<OrderRow>(
							`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1`,
							[orderId],
						);
						const row = result.rows[0];
						if (!row) throw new Error("order vanished inside its transaction");
						return { kind: "created", row };
					}),
				);

				trace.getActiveSpan()?.setAttribute("order.outcome", outcome.kind);
				metrics?.ordersSubmitted.inc({
					outcome:
						outcome.kind === "created"
							? outcome.row.status === "ACCEPTED"
								? "accepted"
								: "rejected"
							: outcome.kind,
				});
				if (outcome.kind === "key_reused") {
					return reply.code(422).send({ error: "idempotency_key_reused" });
				}
				if (outcome.kind === "replayed") {
					reply.header("idempotent-replayed", "true");
				}
				// 201 for accepted and rejected alike, and for replays: an order
				// record exists either way, and its status says what happened.
				return reply.code(201).send(toOrderView(outcome.row));
			} catch (err) {
				if (err instanceof AccountNotFound) {
					return reply.code(404).send({ error: "account_not_found" });
				}
				throw err;
			}
		},
	);

	// Status lookup. Scoped to the caller: someone else's order is "not found",
	// so order IDs can't be used to probe other users.
	app.get<{ Params: { orderId: string }; Headers: { "x-user-id": string } }>(
		"/orders/:orderId",
		{ schema: getOrderSchema },
		async (req, reply) => {
			const { rows } = await pool.query<OrderRow>(
				`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 AND user_id = $2`,
				[req.params.orderId, req.headers["x-user-id"]],
			);
			const row = rows[0];
			if (!row) return reply.code(404).send({ error: "order_not_found" });
			return toOrderView(row);
		},
	);

	// Cancel is allowed only before the worker picks the order up (ADR 0001,
	// "Cancel"). The compare-and-set on status and the release of the money
	// happen in one transaction, so a cancel racing dispatch moves money once.
	app.post<{ Params: { orderId: string }; Headers: { "x-user-id": string } }>(
		"/orders/:orderId/cancel",
		{ schema: getOrderSchema },
		async (req, reply) => {
			const { orderId } = req.params;
			const userId = req.headers["x-user-id"];

			const result = await withTransaction(pool, async (client) => {
				const cancelled = await client.query<{ reserved_amount: string }>(
					`UPDATE orders SET status = 'CANCELLED', updated_at = now()
					 WHERE id = $1 AND user_id = $2 AND status = 'ACCEPTED'
					 RETURNING reserved_amount`,
					[orderId, userId],
				);
				const amount = cancelled.rows[0]?.reserved_amount;
				if (amount !== undefined) {
					await client.query(
						`UPDATE accounts
						 SET cash_available = cash_available + $2,
						     cash_reserved  = cash_reserved  - $2,
						     updated_at     = now()
						 WHERE user_id = $1`,
						[userId, amount],
					);
				}
				const { rows } = await client.query<OrderRow>(
					`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 AND user_id = $2`,
					[orderId, userId],
				);
				return rows[0];
			});

			if (!result) return reply.code(404).send({ error: "order_not_found" });
			// Cancelling twice is fine: the second call just reports CANCELLED.
			if (result.status !== "CANCELLED") {
				return reply
					.code(409)
					.send({ error: "order_not_cancellable", status: result.status });
			}
			return toOrderView(result);
		},
	);
}
