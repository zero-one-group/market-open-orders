import type pg from "pg";

// Gives an order's reserved money back to the account. Call only inside the
// same transaction as the status change that justifies it (ADR 0001, Rule 2).
export async function releaseReservation(
	client: pg.PoolClient,
	userId: string,
	amount: string | number,
): Promise<void> {
	await client.query(
		`UPDATE accounts
		 SET cash_available = cash_available + $2,
		     cash_reserved  = cash_reserved  - $2,
		     updated_at     = now()
		 WHERE user_id = $1`,
		[userId, amount],
	);
}
