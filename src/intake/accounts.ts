import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { MAX_RUPIAH, rupiahFromDb } from "../money.ts";

export type Account = {
	userId: string;
	cashAvailable: number;
	cashReserved: number;
	cashSpent: number;
};

type AccountRow = {
	user_id: string;
	cash_available: string;
	cash_reserved: string;
	cash_spent: string;
};

export function toAccount(row: AccountRow): Account {
	return {
		userId: row.user_id,
		cashAvailable: rupiahFromDb(row.cash_available),
		cashReserved: rupiahFromDb(row.cash_reserved),
		cashSpent: rupiahFromDb(row.cash_spent),
	};
}

const openAccountSchema = {
	body: {
		type: "object",
		required: ["userId", "startingCash"],
		additionalProperties: false,
		properties: {
			userId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
			startingCash: { type: "integer", minimum: 0, maximum: MAX_RUPIAH },
		},
	},
} as const;

// Demo-only seeding endpoint: the BRIEF has no real login, so accounts are
// opened directly for tests and the load test.
export function registerAccountRoutes(
	app: FastifyInstance,
	pool: pg.Pool,
): void {
	app.post<{ Body: { userId: string; startingCash: number } }>(
		"/accounts",
		{ schema: openAccountSchema },
		async (req, reply) => {
			const { userId, startingCash } = req.body;
			const result = await pool.query<AccountRow>(
				`INSERT INTO accounts (user_id, starting_cash, cash_available)
				 VALUES ($1, $2, $2)
				 ON CONFLICT (user_id) DO NOTHING
				 RETURNING user_id, cash_available, cash_reserved, cash_spent`,
				[userId, startingCash],
			);
			const row = result.rows[0];
			if (!row) {
				return reply.code(409).send({ error: "account_exists" });
			}
			return reply.code(201).send(toAccount(row));
		},
	);
}
