import { createPool } from "../src/db.ts";

export const TEST_DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://app:app@127.0.0.1:55433/orders_test";

export function createTestPool(max = 20) {
	return createPool(TEST_DATABASE_URL, max);
}
