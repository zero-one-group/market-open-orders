import { SpanKind } from "@opentelemetry/api";
import type pg from "pg";
import { withTransaction } from "../db.ts";
import type { Exchange } from "../exchange/exchange.ts";
import { buyFeeBps, reserveAmountFor } from "../fees.ts";
import { inSpan } from "../tracing.ts";
import { releaseReservation } from "./money.ts";
import { TokenBucket } from "./token-bucket.ts";

export type DispatcherOptions = {
	/** Most orders claimed per tick. */
	batchSize?: number;
	/** Steady send rate to the exchange. */
	sendsPerSecond?: number;
	/** Advisory lock key that makes this the only worker. */
	lockKey?: number;
	/** Time between ticks when running as a loop. */
	pollMs?: number;
	/** Sends per order before a "not at the exchange" order is FAILED. */
	maxAttempts?: number;
	/** Wait before re-sending an order the exchange never received. */
	retryDelayMs?: number;
	/** Wait before (re-)looking up an UNKNOWN order. */
	lookupDelayMs?: number;
	/** Wait between checks of a SENT order for a fill. */
	fillCheckDelayMs?: number;
};

type SentOrder = {
	id: string;
	user_id: string;
	qty: string;
	reserved_amount: string;
};

type UnknownOrder = {
	id: string;
	user_id: string;
	reserved_amount: string;
	attempts: number;
};

type ClaimedOrder = {
	id: string;
	user_id: string;
	symbol: string;
	qty: string;
	limit_price: string;
	reserved_amount: string;
};

export class WorkerAlreadyRunning extends Error {}

// The single dispatch worker (ADR 0001, "Dispatch"). Every status change is
// a compare-and-set (Rule 3); money moves only in the same transaction as
// the status change that justifies it (Rule 2).
export class Dispatcher {
	private readonly pool: pg.Pool;
	private readonly exchange: Exchange;
	private readonly opts: Required<DispatcherOptions>;
	private readonly bucket: TokenBucket;
	private lockClient: pg.PoolClient | undefined;
	private lockLost: Error | undefined;
	private timer: NodeJS.Timeout | undefined;
	private stopped = false;

	constructor(
		pool: pg.Pool,
		exchange: Exchange,
		options: DispatcherOptions = {},
	) {
		this.pool = pool;
		this.exchange = exchange;
		this.opts = {
			batchSize: 50,
			sendsPerSecond: Number.POSITIVE_INFINITY,
			lockKey: 7_001,
			pollMs: 100,
			maxAttempts: 5,
			retryDelayMs: 500,
			lookupDelayMs: 500,
			fillCheckDelayMs: 500,
			...options,
		};
		this.bucket = new TokenBucket(this.opts.sendsPerSecond);
	}

	/** Takes the single-worker lock; throws if another worker holds it. */
	async start(): Promise<void> {
		const client = await this.pool.connect();
		const { rows } = await client.query<{ locked: boolean }>(
			"SELECT pg_try_advisory_lock($1) AS locked",
			[this.opts.lockKey],
		);
		if (!rows[0]?.locked) {
			client.release();
			throw new WorkerAlreadyRunning("another dispatch worker holds the lock");
		}
		// Losing this connection means losing the lock: stop immediately.
		client.on("error", (err) => {
			this.lockLost = err;
			void this.stop();
		});
		this.lockClient = client;
		await this.recoverInterruptedSends();
	}

	// An order left in DISPATCHING means a previous worker stopped mid-send:
	// it may or may not have reached the exchange. Treat it as UNKNOWN so it
	// is resolved by lookup, never blindly resent. Safe only because we now
	// hold the single-worker lock.
	private async recoverInterruptedSends(): Promise<void> {
		await this.pool.query(
			`UPDATE orders
			 SET status = 'UNKNOWN', last_error = 'worker restarted mid-send',
			     next_attempt_at = now(), updated_at = now()
			 WHERE status = 'DISPATCHING'`,
		);
	}

	/** Runs ticks until stop(). */
	run(onError: (err: unknown) => void = () => {}): void {
		const loop = async () => {
			if (this.stopped) return;
			try {
				await this.tick();
			} catch (err) {
				onError(err);
			}
			if (!this.stopped) this.timer = setTimeout(loop, this.opts.pollMs);
		};
		void loop();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		const client = this.lockClient;
		this.lockClient = undefined;
		if (client) {
			await client
				.query("SELECT pg_advisory_unlock($1)", [this.opts.lockKey])
				.catch(() => undefined);
			// A broken lock connection is destroyed, not returned to the pool.
			client.release(this.lockLost);
		}
	}

	/** One pass of work. Tests call this directly. */
	async tick(): Promise<void> {
		if (!this.lockClient) throw new Error("dispatcher not started");
		await this.sendDue();
		await this.resolveUnknown();
		await this.checkFills();
	}

	private async sendDue(): Promise<void> {
		const allowed = this.bucket.take(this.opts.batchSize);
		if (allowed === 0) return;

		// Claim, commit, then call the exchange: no locks held during the call.
		const { rows } = await this.pool.query<ClaimedOrder>(
			`UPDATE orders
			 SET status = 'DISPATCHING', attempts = attempts + 1, updated_at = now()
			 WHERE id IN (
			   SELECT id FROM orders
			   WHERE status = 'ACCEPTED' AND next_attempt_at <= now()
			   ORDER BY id LIMIT $1
			   FOR UPDATE SKIP LOCKED)
			 RETURNING id, user_id, symbol, qty, limit_price, reserved_amount`,
			[allowed],
		);

		for (const order of rows) {
			await inSpan("order.dispatch", { "order.id": order.id }, () =>
				this.sendOne(order),
			);
		}
	}

	private async sendOne(order: ClaimedOrder): Promise<void> {
		let result: Awaited<ReturnType<Exchange["send"]>>;
		try {
			result = await inSpan(
				"exchange.send",
				{ "order.id": order.id, "order.symbol": order.symbol },
				() =>
					this.exchange.send({
						clientOrderId: order.id,
						symbol: order.symbol,
						qty: Number(order.qty),
						limitPrice: Number(order.limit_price),
					}),
				SpanKind.CLIENT,
			);
		} catch (err) {
			// Timeout or error: the exchange may have it. Keep the money.
			await this.pool.query(
				`UPDATE orders
				 SET status = 'UNKNOWN', last_error = $2, updated_at = now(),
				     next_attempt_at = now() + $3 * interval '1 millisecond'
				 WHERE id = $1 AND status = 'DISPATCHING'`,
				[order.id, String(err), this.opts.lookupDelayMs],
			);
			return;
		}

		if (result.kind === "accepted") {
			await this.pool.query(
				`UPDATE orders SET status = 'SENT', last_error = NULL, updated_at = now(),
				     next_attempt_at = now() + $2 * interval '1 millisecond'
				 WHERE id = $1 AND status = 'DISPATCHING'`,
				[order.id, this.opts.fillCheckDelayMs],
			);
			return;
		}

		// The exchange refused it, so it can never fill: release the money.
		await withTransaction(this.pool, async (client) => {
			const changed = await client.query(
				`UPDATE orders
				 SET status = 'EXCHANGE_REJECTED', reject_reason = $2, updated_at = now()
				 WHERE id = $1 AND status = 'DISPATCHING'`,
				[order.id, result.reason],
			);
			if (changed.rowCount === 1) {
				await releaseReservation(client, order.user_id, order.reserved_amount);
			}
		});
	}

	// UNKNOWN means "the exchange may have it". Ask the exchange; release money
	// only when it confirms the order will never fill (ADR 0001, Rule 1).
	private async resolveUnknown(): Promise<void> {
		const { rows } = await this.pool.query<UnknownOrder>(
			`SELECT id, user_id, reserved_amount, attempts FROM orders
			 WHERE status = 'UNKNOWN' AND next_attempt_at <= now()
			 ORDER BY next_attempt_at LIMIT $1`,
			[this.opts.batchSize],
		);
		for (const order of rows) {
			await this.resolveOne(order);
		}
	}

	private async resolveOne(order: UnknownOrder): Promise<void> {
		let found: Awaited<ReturnType<Exchange["lookup"]>>;
		try {
			found = await this.exchange.lookup(order.id);
		} catch (err) {
			// Can't tell yet: stay UNKNOWN, money stays reserved, ask again later.
			await this.pool.query(
				`UPDATE orders
				 SET last_error = $2, updated_at = now(),
				     next_attempt_at = now() + $3 * interval '1 millisecond'
				 WHERE id = $1 AND status = 'UNKNOWN'`,
				[order.id, String(err), this.opts.lookupDelayMs],
			);
			return;
		}

		switch (found.kind) {
			case "open":
			case "filled":
				// The exchange has it. Fills are settled from SENT, on the same
				// schedule as any other sent order.
				await this.pool.query(
					`UPDATE orders
					 SET status = 'SENT', last_error = NULL, updated_at = now(),
					     next_attempt_at = now() + $2 * interval '1 millisecond'
					 WHERE id = $1 AND status = 'UNKNOWN'`,
					[order.id, this.opts.fillCheckDelayMs],
				);
				return;
			case "rejected":
				await this.finishAndRelease(
					order,
					"UNKNOWN",
					"EXCHANGE_REJECTED",
					found.reason,
				);
				return;
			case "not_found":
				if (order.attempts < this.opts.maxAttempts) {
					// Never arrived: safe to send again under the same order ID.
					await this.pool.query(
						`UPDATE orders
						 SET status = 'ACCEPTED', updated_at = now(),
						     next_attempt_at = now() + $2 * interval '1 millisecond'
						 WHERE id = $1 AND status = 'UNKNOWN'`,
						[order.id, this.opts.retryDelayMs],
					);
				} else {
					await this.finishAndRelease(
						order,
						"UNKNOWN",
						"FAILED",
						"not_received_by_exchange",
					);
				}
				return;
		}
	}

	// Final status that can never fill, plus releasing the money, in one
	// transaction; only if the order is still in `from`.
	private async finishAndRelease(
		order: { id: string; user_id: string; reserved_amount: string },
		from: "UNKNOWN" | "SENT",
		status: "EXCHANGE_REJECTED" | "FAILED",
		reason: string,
	): Promise<void> {
		await withTransaction(this.pool, async (client) => {
			const changed = await client.query(
				`UPDATE orders
				 SET status = $2, reject_reason = $3, updated_at = now()
				 WHERE id = $1 AND status = $4`,
				[order.id, status, reason, from],
			);
			if (changed.rowCount === 1) {
				await releaseReservation(client, order.user_id, order.reserved_amount);
			}
		});
	}

	// SENT orders are checked at the exchange until they fill or are refused.
	private async checkFills(): Promise<void> {
		const { rows } = await this.pool.query<SentOrder>(
			`SELECT id, user_id, qty, reserved_amount FROM orders
			 WHERE status = 'SENT' AND next_attempt_at <= now()
			 ORDER BY next_attempt_at LIMIT $1`,
			[this.opts.batchSize],
		);
		for (const order of rows) {
			await this.checkOne(order);
		}
	}

	private async checkOne(order: SentOrder): Promise<void> {
		let found: Awaited<ReturnType<Exchange["lookup"]>>;
		try {
			found = await this.exchange.lookup(order.id);
		} catch (err) {
			await this.checkAgainLater(order.id, String(err));
			return;
		}

		if (found.kind === "filled") {
			await this.settleFill(order, found.fillPrice);
		} else if (found.kind === "rejected") {
			await this.finishAndRelease(
				order,
				"SENT",
				"EXCHANGE_REJECTED",
				found.reason,
			);
		} else {
			// Still open, or (anomaly) the exchange lost it: keep holding.
			await this.checkAgainLater(
				order.id,
				found.kind === "not_found" ? "sent order not found at exchange" : null,
			);
		}
	}

	private async checkAgainLater(id: string, error: string | null) {
		await this.pool.query(
			`UPDATE orders
			 SET last_error = $2, updated_at = now(),
			     next_attempt_at = now() + $3 * interval '1 millisecond'
			 WHERE id = $1 AND status = 'SENT'`,
			[id, error, this.opts.fillCheckDelayMs],
		);
	}

	// FILLED: the cost moves from reserved to spent, the rest of the
	// reservation goes back to available. One transaction (Rule 2).
	private async settleFill(order: SentOrder, fillPrice: number): Promise<void> {
		const cost = reserveAmountFor(Number(order.qty), fillPrice, buyFeeBps());
		const reserved = BigInt(order.reserved_amount);
		if (cost > reserved) {
			// Can't happen while fill price ≤ limit and the fee rate is unchanged.
			// Never overspend: leave it SENT for a person to look at.
			throw new Error(
				`order ${order.id}: fill cost ${cost} exceeds reservation ${reserved}`,
			);
		}
		await withTransaction(this.pool, async (client) => {
			const changed = await client.query(
				`UPDATE orders
				 SET status = 'FILLED', fill_price = $2, fill_cost = $3,
				     last_error = NULL, updated_at = now()
				 WHERE id = $1 AND status = 'SENT'`,
				[order.id, fillPrice, cost],
			);
			if (changed.rowCount !== 1) return;
			await client.query(
				`UPDATE accounts
				 SET cash_reserved  = cash_reserved  - $2,
				     cash_spent     = cash_spent     + $3,
				     cash_available = cash_available + ($2 - $3),
				     updated_at     = now()
				 WHERE user_id = $1`,
				[order.user_id, reserved, cost],
			);
		});
	}
}
