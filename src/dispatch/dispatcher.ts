import type pg from "pg";
import { withTransaction } from "../db.ts";
import type { Exchange } from "../exchange/exchange.ts";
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
		client.on("error", () => this.stop());
		this.lockClient = client;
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
			client.release();
		}
	}

	/** One pass of work. Tests call this directly. */
	async tick(): Promise<void> {
		if (!this.lockClient) throw new Error("dispatcher not started");
		await this.sendDue();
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
			await this.sendOne(order);
		}
	}

	private async sendOne(order: ClaimedOrder): Promise<void> {
		let result: Awaited<ReturnType<Exchange["send"]>>;
		try {
			result = await this.exchange.send({
				clientOrderId: order.id,
				symbol: order.symbol,
				qty: Number(order.qty),
				limitPrice: Number(order.limit_price),
			});
		} catch (err) {
			// Timeout or error: the exchange may have it. Keep the money.
			await this.pool.query(
				`UPDATE orders
				 SET status = 'UNKNOWN', last_error = $2, updated_at = now()
				 WHERE id = $1 AND status = 'DISPATCHING'`,
				[order.id, String(err)],
			);
			return;
		}

		if (result.kind === "accepted") {
			await this.pool.query(
				`UPDATE orders SET status = 'SENT', last_error = NULL, updated_at = now()
				 WHERE id = $1 AND status = 'DISPATCHING'`,
				[order.id],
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
}
