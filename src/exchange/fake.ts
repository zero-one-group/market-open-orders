import {
	type Exchange,
	type ExchangeOrder,
	ExchangeTimeout,
	type LookupResult,
	type SendResult,
} from "./exchange.ts";

export type FakeExchangeOptions = {
	/** Delay before every answer. */
	latencyMs?: number;
	/** Share of new orders the exchange refuses. */
	rejectRate?: number;
	/** Share of sends that time out before the exchange receives the order. */
	lostRequestRate?: number;
	/** Share of sends the exchange receives, but whose answer is lost. */
	lostResponseRate?: number;
	/** Share of lookups that time out. */
	lookupTimeoutRate?: number;
	/** An open order is filled once it is this old. */
	fillAfterMs?: number;
	/** Fills land up to this many basis points below the limit price. */
	priceImprovementBps?: number;
	/** Injected for deterministic tests. */
	random?: () => number;
	now?: () => number;
};

type Stored = {
	order: ExchangeOrder;
	receivedAt: number;
	state:
		| { kind: "open" }
		| { kind: "filled"; fillPrice: number }
		| { kind: "rejected"; reason: string };
};

// In-memory stand-in for the stock exchange: delays, refusals, lost
// requests, lost responses, fills. Repeated client order IDs are ignored.
export class FakeExchange implements Exchange {
	private readonly orders = new Map<string, Stored>();
	private opts: Required<FakeExchangeOptions>;
	/** Number of send calls, including repeats and lost requests. */
	sendCalls = 0;

	constructor(options: FakeExchangeOptions = {}) {
		this.opts = {
			latencyMs: 0,
			rejectRate: 0,
			lostRequestRate: 0,
			lostResponseRate: 0,
			lookupTimeoutRate: 0,
			fillAfterMs: 0,
			priceImprovementBps: 0,
			random: Math.random,
			now: Date.now,
			...options,
		};
	}

	/** Changes behaviour on the fly, e.g. to stop losing requests. */
	configure(options: FakeExchangeOptions): void {
		this.opts = { ...this.opts, ...options };
	}

	/** Orders the exchange actually holds (each client order ID once). */
	get received(): number {
		return this.orders.size;
	}

	async send(order: ExchangeOrder): Promise<SendResult> {
		this.sendCalls++;
		await this.delay();
		const { random } = this.opts;

		if (random() < this.opts.lostRequestRate) throw new ExchangeTimeout();

		let stored = this.orders.get(order.clientOrderId);
		if (!stored) {
			stored = {
				order,
				receivedAt: this.opts.now(),
				state:
					random() < this.opts.rejectRate
						? { kind: "rejected", reason: "exchange_refused" }
						: { kind: "open" },
			};
			this.orders.set(order.clientOrderId, stored);
		}

		if (random() < this.opts.lostResponseRate) throw new ExchangeTimeout();

		return stored.state.kind === "rejected"
			? { kind: "rejected", reason: stored.state.reason }
			: { kind: "accepted" };
	}

	async lookup(clientOrderId: string): Promise<LookupResult> {
		await this.delay();
		if (this.opts.random() < this.opts.lookupTimeoutRate) {
			throw new ExchangeTimeout("exchange lookup did not answer in time");
		}
		const stored = this.orders.get(clientOrderId);
		if (!stored) return { kind: "not_found" };

		if (
			stored.state.kind === "open" &&
			this.opts.now() - stored.receivedAt >= this.opts.fillAfterMs
		) {
			const { limitPrice } = stored.order;
			const improvement = Math.floor(
				(limitPrice * this.opts.priceImprovementBps * this.opts.random()) /
					10_000,
			);
			stored.state = { kind: "filled", fillPrice: limitPrice - improvement };
		}
		return stored.state;
	}

	private delay(): Promise<void> {
		const ms = this.opts.latencyMs;
		return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
	}
}
