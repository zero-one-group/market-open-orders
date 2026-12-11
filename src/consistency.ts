import type pg from "pg";

export type Inconsistency = {
	userId: string;
	problem: "money_not_conserved" | "reserved_mismatch";
	detail: string;
};

// ADR 0001, "Correctness checks": for every account,
//  1. available + reserved + spent = starting cash (no rupiah created or lost)
//  2. reserved = sum of reserved_amount over orders that still hold money
//     (ACCEPTED, DISPATCHING, SENT, UNKNOWN).
export async function findInconsistentAccounts(
	pool: pg.Pool,
): Promise<Inconsistency[]> {
	const { rows } = await pool.query<{
		user_id: string;
		starting_cash: string;
		total: string;
		cash_reserved: string;
		held: string;
	}>(
		`SELECT a.user_id, a.starting_cash,
		        a.cash_available + a.cash_reserved + a.cash_spent AS total,
		        a.cash_reserved,
		        coalesce(h.held, 0) AS held
		 FROM accounts a
		 LEFT JOIN (
		   SELECT user_id, sum(reserved_amount) AS held FROM orders
		   WHERE status IN ('ACCEPTED', 'DISPATCHING', 'SENT', 'UNKNOWN')
		   GROUP BY user_id
		 ) h ON h.user_id = a.user_id
		 WHERE a.cash_available + a.cash_reserved + a.cash_spent <> a.starting_cash
		    OR a.cash_reserved <> coalesce(h.held, 0)`,
	);
	return rows.map((r) =>
		r.total !== r.starting_cash
			? {
					userId: r.user_id,
					problem: "money_not_conserved",
					detail: `total ${r.total} ≠ starting ${r.starting_cash}`,
				}
			: {
					userId: r.user_id,
					problem: "reserved_mismatch",
					detail: `reserved ${r.cash_reserved} ≠ held by orders ${r.held}`,
				},
	);
}
