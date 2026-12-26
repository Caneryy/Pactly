/** Issue #272: every state-changing call declares, in one place, which
 * query keys it invalidates or updates. Hook mutations apply their entry
 * on success; imperative multi-step calls (build -> sign -> submit) apply
 * theirs through {@link applyMutationInvalidations} once the step lands.
 * A test enumerates this map and fails for any mutation without declared
 * invalidations. Chain-dependent states are never written optimistically;
 * `optimistic: true` is only for results known immediately (a saved shop,
 * a silenced reminder), with rollback on failure at the call site. */
import type { QueryClient, QueryKey } from "@tanstack/react-query";

import { queryKeys } from "./keys";

export interface MutationContext {
  wallet?: string;
  bookingId?: string;
  providerId?: string;
}

export interface MutationDefinition {
  /** Keys invalidated (or seeded) when the mutation succeeds. */
  invalidates: (ctx: MutationContext) => readonly QueryKey[];
  /** True only when the result is known immediately and safe to show
   * before the server answers, with rollback on failure. */
  optimistic?: boolean;
}

const bookingKeys = (ctx: MutationContext): QueryKey[] => [
  queryKeys.booking(ctx.bookingId, ctx.wallet),
  queryKeys.me.bookings(ctx.wallet),
  queryKeys.me.providerBookings(ctx.wallet),
  queryKeys.me.events(ctx.wallet),
];

const providerKeys = (ctx: MutationContext): QueryKey[] => [
  queryKeys.me.provider(ctx.wallet),
  queryKeys.providers.all(),
];

export const mutationDefinitions = {
  holdSlot: { invalidates: bookingKeys },
  rescheduleBooking: { invalidates: bookingKeys },
  cancelHold: { invalidates: bookingKeys, optimistic: true },
  lockDeposit: { invalidates: bookingKeys },
  fundDeposit: { invalidates: bookingKeys },
  reconcileBooking: { invalidates: bookingKeys },
  submitSignedTransaction: { invalidates: bookingKeys },
  completeAppointment: { invalidates: bookingKeys },
  approveAppointment: { invalidates: bookingKeys },
  releaseDeposit: { invalidates: bookingKeys },
  openDispute: { invalidates: bookingKeys },
  withdrawDispute: { invalidates: bookingKeys },
  resolveDispute: {
    invalidates: (ctx) => [...bookingKeys(ctx), queryKeys.admin.disputes(ctx.wallet)],
  },
  buildBalancePayment: { invalidates: bookingKeys },
  submitBalancePayment: { invalidates: bookingKeys },
  buildBalanceSwap: { invalidates: bookingKeys },
  submitBalanceSwap: { invalidates: bookingKeys },
  markBalancePaidCash: { invalidates: bookingKeys },
  markBookingArrived: { invalidates: bookingKeys },
  declineHold: { invalidates: bookingKeys },
  createBookingReview: {
    invalidates: (ctx) => [...bookingKeys(ctx), queryKeys.providers.profile(ctx.providerId, ctx.wallet)],
  },
  updateIntakeAnswers: { invalidates: bookingKeys },
  correctInPersonBalance: { invalidates: bookingKeys },
  setLateNote: { invalidates: bookingKeys },
  silenceBookingReminder: { invalidates: bookingKeys, optimistic: true },
  requestAnchorChallenge: { invalidates: bookingKeys },
  verifyAnchorChallenge: { invalidates: bookingKeys },
  openLocalDeposit: { invalidates: bookingKeys },
  submitLocalDepositTrustline: { invalidates: bookingKeys },
  simulateLocalDeposit: { invalidates: bookingKeys },
  updateProviderRules: { invalidates: providerKeys },
  setProviderBookingsPaused: { invalidates: providerKeys },
  updateProviderTimezone: { invalidates: providerKeys },
  updateProviderBreaks: { invalidates: providerKeys },
  updateProviderAvailability: { invalidates: providerKeys },
  closeDate: {
    invalidates: (ctx) => [queryKeys.me.closedDates(ctx.wallet), queryKeys.providers.all()],
  },
  reopenDate: {
    invalidates: (ctx) => [queryKeys.me.closedDates(ctx.wallet), queryKeys.providers.all()],
  },
  updateProviderProfile: {
    invalidates: (ctx) => [
      queryKeys.me.provider(ctx.wallet),
      queryKeys.providers.all(),
      queryKeys.me.insights(ctx.wallet),
    ],
  },
  closeProviderDate: {
    invalidates: (ctx) => [...providerKeys(ctx), queryKeys.me.providerBookings(ctx.wallet)],
  },
  startCashOut: {
    invalidates: (ctx) => [queryKeys.me.cashOut(ctx.wallet)],
  },
  submitCashOut: {
    invalidates: (ctx) => [queryKeys.me.cashOut(ctx.wallet)],
  },
  requestCashOutAnchorChallenge: {
    invalidates: (ctx) => [queryKeys.me.cashOut(ctx.wallet)],
  },
  verifyCashOutAnchorChallenge: {
    invalidates: (ctx) => [queryKeys.me.cashOut(ctx.wallet)],
  },
  submitProviderApplication: {
    invalidates: (ctx) => [queryKeys.me.application(ctx.wallet), queryKeys.me.provider(ctx.wallet)],
  },
  updateProviderApplication: {
    invalidates: (ctx) => [queryKeys.me.application(ctx.wallet), queryKeys.me.provider(ctx.wallet)],
  },
  decideProviderApplication: {
    invalidates: (ctx) => [queryKeys.admin.applications(ctx.wallet), queryKeys.providers.all()],
  },
  saveProviderApplicationNote: {
    invalidates: (ctx) => [queryKeys.admin.applications(ctx.wallet)],
  },
  saveShop: {
    invalidates: (ctx) => [
      queryKeys.me.savedShops(ctx.wallet),
      queryKeys.me.isShopSaved(ctx.providerId, ctx.wallet),
    ],
    optimistic: true,
  },
  unsaveShop: {
    invalidates: (ctx) => [
      queryKeys.me.savedShops(ctx.wallet),
      queryKeys.me.isShopSaved(ctx.providerId, ctx.wallet),
    ],
    optimistic: true,
  },
  joinWaitlist: {
    invalidates: (ctx) => [queryKeys.providers.profile(ctx.providerId, ctx.wallet)],
  },
  submitShopReport: {
    invalidates: (ctx) => [queryKeys.providers.profile(ctx.providerId, ctx.wallet)],
  },
} as const satisfies Record<string, MutationDefinition>;

export type MutationName = keyof typeof mutationDefinitions;

export function applyMutationInvalidations(
  queryClient: QueryClient,
  name: MutationName,
  ctx: MutationContext = {},
): void {
  for (const queryKey of mutationDefinitions[name].invalidates(ctx)) {
    void queryClient.invalidateQueries({ queryKey });
  }
}
