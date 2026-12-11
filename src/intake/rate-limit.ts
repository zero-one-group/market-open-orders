import type { FastifyInstance } from "fastify";

export type RateLimitOptions = {
	/** Requests per second each user may make on average. */
	perSecond: number;
	/** Short bursts allowed above the average (e.g. a double-tap). */
	burst: number;
	now?: () => number;
};

type Bucket = { tokens: number; last: number };

const MAX_TRACKED_USERS = 100_000;

// Per-user token buckets, in memory: there is one API process (ADR 0001).
// One user hammering "Buy" or "status" can't starve everyone else.
export function registerUserRateLimit(
	app: FastifyInstance,
	options: RateLimitOptions,
): void {
	const now = options.now ?? Date.now;
	const buckets = new Map<string, Bucket>();

	app.addHook("onRequest", async (req, reply) => {
		const userId = req.headers["x-user-id"];
		if (typeof userId !== "string" || userId === "") return;

		const t = now();
		if (buckets.size > MAX_TRACKED_USERS) {
			// Forget users idle long enough to be full again.
			for (const [key, b] of buckets) {
				if ((t - b.last) / 1_000 >= options.burst / options.perSecond) {
					buckets.delete(key);
				}
			}
		}
		const b = buckets.get(userId) ?? { tokens: options.burst, last: t };
		b.tokens = Math.min(
			options.burst,
			b.tokens + ((t - b.last) / 1_000) * options.perSecond,
		);
		b.last = t;
		buckets.set(userId, b);

		if (b.tokens < 1) {
			const waitSeconds = Math.ceil((1 - b.tokens) / options.perSecond);
			return reply
				.code(429)
				.header("retry-after", String(waitSeconds))
				.send({ error: "rate_limited" });
		}
		b.tokens -= 1;
	});
}
