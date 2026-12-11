// k6 load test: the 09:00 market open.
//   market_open      orders ramp to RATE/s and hold (5% double-tap the same
//                    idempotency key, 3% cancel right away)
//   status_polling   users refreshing their order status twice a second
//   aggressive       a few clients looping on one user id with no pause
// Run with `npm run load` while `npm run up` is running.
import { check, sleep } from "k6";
import http from "k6/http";
import { Counter } from "k6/metrics";

const BASE = __ENV.BASE_URL || "http://host.docker.internal:3000";
const RATE = Number(__ENV.RATE || 400);
const HOLD = __ENV.HOLD || "30s";
const USERS = Number(__ENV.USERS || 2000);
const JSON_HEADERS = { "content-type": "application/json" };

const server5xx = new Counter("server_5xx");
const replayMismatch = new Counter("replay_mismatch");

export const options = {
	setupTimeout: "2m",
	scenarios: {
		market_open: {
			executor: "ramping-arrival-rate",
			exec: "marketOpen",
			startRate: 20,
			timeUnit: "1s",
			preAllocatedVUs: 200,
			maxVUs: 1000,
			stages: [
				{ target: RATE, duration: "5s" }, // 08:59:55 → 09:00
				{ target: RATE, duration: HOLD },
				{ target: 20, duration: "5s" },
			],
		},
		status_polling: {
			executor: "constant-vus",
			exec: "statusPolling",
			vus: 50,
			duration: "40s",
		},
		aggressive: {
			executor: "constant-vus",
			exec: "aggressive",
			vus: 5,
			duration: "40s",
		},
	},
	thresholds: {
		// BRIEF: time to acknowledge an order, p99 < 500 ms.
		"http_req_duration{scenario:market_open}": ["p(99)<500"],
		"checks{scenario:market_open}": ["rate>0.999"],
		server_5xx: ["count==0"],
		replay_mismatch: ["count==0"],
	},
	summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
};

export function setup() {
	const run = `${Date.now().toString(36)}`;
	const users = [];
	for (let i = 0; i < USERS; i += 100) {
		const batch = [];
		for (let j = i; j < Math.min(i + 100, USERS); j++) {
			const userId = `load-${run}-${j}`;
			users.push(userId);
			// Some users are short of money, so REJECTED happens too.
			const startingCash = j % 10 === 0 ? 50_000 : 500_000_000;
			batch.push([
				"POST",
				`${BASE}/accounts`,
				JSON.stringify({ userId, startingCash }),
				{ headers: JSON_HEADERS },
			]);
		}
		for (const res of http.batch(batch)) {
			if (res.status !== 201)
				throw new Error(`setup: ${res.status} ${res.body}`);
		}
	}
	return { run, users, hammer: users[0] };
}

function submit(userId, key) {
	const symbols = ["BBRI", "BBCA", "TLKM", "ASII", "GOTO"];
	return http.post(
		`${BASE}/orders`,
		JSON.stringify({
			symbol: symbols[Math.floor(Math.random() * symbols.length)],
			qty: 100 * (1 + Math.floor(Math.random() * 10)),
			limitPrice: 100 + Math.floor(Math.random() * 9_900),
		}),
		{
			headers: { ...JSON_HEADERS, "x-user-id": userId, "idempotency-key": key },
			tags: { name: "POST /orders" },
		},
	);
}

function count5xx(res) {
	if (res.status >= 500) server5xx.add(1);
}

export function marketOpen(data) {
	const userId = data.users[Math.floor(Math.random() * data.users.length)];
	const key = `${data.run}-${__VU}-${__ITER}`;
	const res = submit(userId, key);
	count5xx(res);
	const ok = check(res, {
		"order acknowledged (201)": (r) => r.status === 201,
		"ACCEPTED or REJECTED": (r) =>
			r.status === 201 && ["ACCEPTED", "REJECTED"].includes(r.json("status")),
	});
	if (!ok) return;

	const roll = Math.random();
	if (roll < 0.05) {
		// Double-tap: resend the exact request with the same key; must get
		// the same order back, not a second one.
		const again = http.post(res.request.url, res.request.body, {
			headers: { ...JSON_HEADERS, "x-user-id": userId, "idempotency-key": key },
			tags: { name: "POST /orders (replay)" },
		});
		count5xx(again);
		if (again.status !== 201 || again.json("orderId") !== res.json("orderId")) {
			replayMismatch.add(1);
		}
	} else if (roll < 0.08) {
		const cancel = http.post(
			`${BASE}/orders/${res.json("orderId")}/cancel`,
			null,
			{
				headers: { "x-user-id": userId },
				tags: { name: "POST /orders/:id/cancel" },
			},
		);
		count5xx(cancel);
		// 200 if still ACCEPTED, 409 if the worker already sent it.
		check(cancel, {
			"cancel 200 or 409": (r) => [200, 409].includes(r.status),
		});
	}
}

const mine = {}; // per VU: the order this user keeps refreshing

export function statusPolling(data) {
	const userId = data.users[(__VU * 7) % data.users.length];
	if (!mine.orderId) {
		const res = submit(userId, `${data.run}-poll-${__VU}`);
		count5xx(res);
		if (res.status === 201) mine.orderId = res.json("orderId");
	} else {
		const res = http.get(`${BASE}/orders/${mine.orderId}`, {
			headers: { "x-user-id": userId },
			tags: { name: "GET /orders/:id" },
		});
		count5xx(res);
		check(res, { "status 200 or 429": (r) => [200, 429].includes(r.status) });
	}
	sleep(0.5);
}

export function aggressive(data) {
	const res = http.get(`${BASE}/orders/1`, {
		headers: { "x-user-id": data.hammer },
		tags: { name: "GET /orders/:id (aggressive)" },
	});
	count5xx(res);
	check(res, {
		"aggressive client limited (404/429)": (r) => [404, 429].includes(r.status),
	});
}
