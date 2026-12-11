// Allows `perSecond` actions per second on average, with bursts up to
// `burst`. Used to send to the exchange at a steady rate (BRIEF assumption 6).
export class TokenBucket {
	private readonly perSecond: number;
	private readonly burst: number;
	private readonly now: () => number;
	private tokens: number;
	private last: number;

	constructor(
		perSecond: number,
		burst: number = perSecond,
		now: () => number = Date.now,
	) {
		this.perSecond = perSecond;
		this.burst = burst;
		this.now = now;
		this.tokens = burst;
		this.last = now();
	}

	/** Takes up to `wanted` tokens and returns how many it got. */
	take(wanted: number): number {
		if (!Number.isFinite(this.perSecond)) return wanted;
		const t = this.now();
		this.tokens = Math.min(
			this.burst,
			this.tokens + ((t - this.last) / 1_000) * this.perSecond,
		);
		this.last = t;
		const granted = Math.min(wanted, Math.floor(this.tokens));
		this.tokens -= granted;
		return granted;
	}
}
