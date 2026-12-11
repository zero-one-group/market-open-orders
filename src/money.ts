// Money is whole rupiah. PostgreSQL bigint arrives from `pg` as a string;
// convert it explicitly and refuse anything outside the safe integer range.
export function rupiahFromDb(value: string | number): number {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(n)) {
		throw new Error(`amount out of safe integer range: ${value}`);
	}
	return n;
}

// Largest amount the API accepts: 1 quadrillion rupiah, well below 2^53.
export const MAX_RUPIAH = 1_000_000_000_000_000;
