// Buy fee in basis points (0.15% = 15 bps), per stockbit.com/info/mulai-investasi.
export const DEFAULT_BUY_FEE_BPS = 15;

export function buyFeeBps(): number {
	const raw = process.env.BUY_FEE_BPS;
	return raw === undefined ? DEFAULT_BUY_FEE_BPS : Number(raw);
}

// Amount to reserve for a buy: qty × price plus the fee, rounded UP so we
// never reserve less than the order could cost (ADR 0002). Integer math only.
export function reserveAmountFor(
	qty: number,
	limitPrice: number,
	feeBps: number,
): bigint {
	const gross = BigInt(qty) * BigInt(limitPrice);
	const feeNumerator = gross * BigInt(feeBps);
	const fee = (feeNumerator + 9_999n) / 10_000n; // ceil for non-negatives
	return gross + fee;
}
