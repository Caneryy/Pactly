/**
 * Issue #245: turns the two lira amounts an admin types into the smallest-unit
 * integer strings `POST /admin/bookings/:id/resolve` takes for a split. Each
 * side is converted with the same helper every other amount uses
 * (`tryToUsdcSmallestUnit`), then both must add up to the booking's deposit
 * exactly -- the backend re-checks the same rule.
 */
import { tryToUsdcSmallestUnit } from "./money.js";

export interface SplitResolutionAmounts {
  clientAmount: string;
  providerAmount: string;
}

export type SplitConversion =
  | { ok: true; amounts: SplitResolutionAmounts }
  | { ok: false; error: string };

export function splitTryToAmounts(
  depositSmallestUnit: string,
  clientTryInput: string,
  providerTryInput: string,
  rate: string,
): SplitConversion {
  const clientAmount = tryToUsdcSmallestUnit(clientTryInput, rate);
  const providerAmount = tryToUsdcSmallestUnit(providerTryInput, rate);
  if (clientAmount === undefined || providerAmount === undefined) {
    return { ok: false, error: "Enter both amounts in lira." };
  }
  if (BigInt(clientAmount) + BigInt(providerAmount) !== BigInt(depositSmallestUnit)) {
    return { ok: false, error: "The two amounts must add up to the deposit exactly." };
  }
  if (BigInt(clientAmount) === 0n && BigInt(providerAmount) === 0n) {
    return { ok: false, error: "A split must pay at least one side." };
  }
  return { ok: true, amounts: { clientAmount, providerAmount } };
}
