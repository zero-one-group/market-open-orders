import { expect, test } from "vitest";
import { reserveAmountFor } from "../src/fees.ts";

test("reserve amount adds the fee and rounds it up to the next rupiah", () => {
	expect(reserveAmountFor(100, 9_000, 15)).toBe(901_350n); // fee exactly 1,350
	expect(reserveAmountFor(1, 1, 15)).toBe(2n); // fee 0.0015 → 1
	expect(reserveAmountFor(3, 333, 15)).toBe(1_001n); // 999 + fee 1.4985 → 2
});
