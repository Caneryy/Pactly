/**
 * The cancellation and no-show policy (decided 2026-09-18, "who cancels
 * decides"): the provider cancelling, or the provider not showing up, both
 * point at a full refund to the client; the client not showing up points at
 * the full deposit going to the provider; the client cancelling points at a
 * full refund at or before `cancelDeadline`, and the full deposit to the
 * provider after it. `"disagreement"` has no policy-implied outcome at all --
 * `undefined`, never a guessed value.
 *
 * Shared by `services/booking.ts` (which states it to the opener before a
 * dispute) and the reconciler (which records it when the chain confirms the
 * dispute), so the two can never derive different suggestions.
 */
import type { DisputeOutcome, DisputeReason } from "../db/schema.js";

export function computeSuggestedOutcome(
  reason: DisputeReason,
  booking: { cancelDeadline: number },
  now: number,
): DisputeOutcome | undefined {
  switch (reason) {
    case "provider-cancel":
    case "provider-no-show":
      return "refund-client";
    case "client-no-show":
      return "pay-provider";
    case "client-cancel":
      return now <= booking.cancelDeadline ? "refund-client" : "pay-provider";
    case "disagreement":
      return undefined;
  }
}
