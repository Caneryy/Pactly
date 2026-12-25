import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPost, apiPut, ApiError } from "../client";
import { queryKeys, STALE_TIMES, pollWhile } from "../keys";
import { applyMutationInvalidations } from "../mutations";
import type * as T from "../types";
import type { Session } from "../../wallet";
// Type aliases so the moved hook bodies keep their original names.
type ActionResponse = T.ActionResponse;
type InPersonBalance = T.InPersonBalance;
type IntakeAnswer = T.IntakeAnswer;
type AdminDisputesResponse = T.AdminDisputesResponse;
type BalancePaymentBuildResponse = T.BalancePaymentBuildResponse;
type BalancePaymentSubmitResponse = T.BalancePaymentSubmitResponse;
type BookingView = T.BookingView;
type CategoriesResponse = T.CategoriesResponse;
type CloseProviderDateResponse = T.CloseProviderDateResponse;
type DiscoverFiltersParams = T.DiscoverFiltersParams;
type DisputeOutcome = T.DisputeOutcome;
type DisputeReason = T.DisputeReason;
type FundResponse = T.FundResponse;
type HoldSlotResponse = T.HoldSlotResponse;
type LockResponse = T.LockResponse;
type MyBookingsResponse = T.MyBookingsResponse;
type MyEventsResponse = T.MyEventsResponse;
type OpenDisputeResponse = T.OpenDisputeResponse;
type ProofResponse = T.ProofResponse;
type ProviderBookingsResponse = T.ProviderBookingsResponse;
type ProviderBreak = T.ProviderBreak;
type ProviderProfile = T.ProviderProfile;
type ProvidersResponse = T.ProvidersResponse;
type QuoteResponse = T.QuoteResponse;
type ReleaseDepositResponse = T.ReleaseDepositResponse;
type ResolveDisputeResponse = T.ResolveDisputeResponse;
type SubmitResponse = T.SubmitResponse;
type SuggestResponse = T.SuggestResponse;
type AnchorChallengeResponse = T.AnchorChallengeResponse;
type LocalDepositView = T.LocalDepositView;
type OpenLocalDepositResponse = T.OpenLocalDepositResponse;
type AdminApplicationsResponse = T.AdminApplicationsResponse;
type AdminProviderApplication = T.AdminProviderApplication;
type DepositPreviewInput = T.DepositPreviewInput;
type DepositPreviewResponse = T.DepositPreviewResponse;
type OwnProviderApplicationResponse = T.OwnProviderApplicationResponse;
type ProviderApplicationInput = T.ProviderApplicationInput;
type ProviderApplicationOutcome = T.ProviderApplicationOutcome;
type ProviderReview = T.ProviderReview;
type RateResponse = T.RateResponse;
type SaveShopResponse = T.SaveShopResponse;
type UnsaveShopResponse = T.UnsaveShopResponse;
type IsShopSavedResponse = T.IsShopSavedResponse;
type SavedShopsResponse = T.SavedShopsResponse;
type ShopReportSubmitResponse = T.ShopReportSubmitResponse;
type ShopReportsListResponse = T.ShopReportsListResponse;
type ClosedDatesResponse = T.ClosedDatesResponse;
type ProviderProfileEditInput = T.ProviderProfileEditInput;
type CashOutBalance = T.CashOutBalance;
type CashOutsResponse = T.CashOutsResponse;
type StartCashOutResponse = T.StartCashOutResponse;
type CashOutView = T.CashOutView;
type DepositWeekTotals = T.DepositWeekTotals;
type VerifiedSessionsResponse = T.VerifiedSessionsResponse;

// ---------------------------------------------------------------------------
// Story 3.4: the client booking flow. `BookingPage.tsx` drives lock/fund/
// submit imperatively (each step waits on a wallet signature before the
// next call is even built), so those three are plain async functions, not
// mutations -- only the hold and the polling read need TanStack Query's own
// caching/retry behavior.
// ---------------------------------------------------------------------------

export interface HoldSlotInput {
  providerId: string;
  slotStartsAt: number;
  tzOffsetMinutes?: number;
  /** Optional client contact email for the shop's post-release mailto draft. */
  clientEmail?: string;
  renewExpired?: boolean;
  /** Issue #359: a staff member's id; omitted or "any" lets the shop assign one. */
  staffId?: string;
}

/**
 * Review follow-up: `mutateAsync` takes the token as part of its own call
 * arguments now, rather than closing over whatever `session` this hook was
 * *rendered* with. `BookingPage.tsx`'s first-time sign-in flow calls
 * `signIn()`, then immediately holds the slot in the very same function --
 * `setSession(activeSession)` only takes effect on the *next* render, so a
 * `useHoldSlot(session)`-style hook would still capture the old (absent)
 * session in its `mutationFn` closure for that same call. Passing the
 * fresh token explicitly avoids relying on a render that has not happened
 * yet.
 */
export function useHoldSlot() {
  return useMutation({
    mutationFn: ({ token, ...input }: HoldSlotInput & { token: string }) => apiPost<HoldSlotResponse>("/bookings/hold", input, token),
  });
}

/** `POST /bookings/:id/reschedule` -- move a locked booking to another open
 * slot of the same shop while inside its free-cancellation window. The
 * escrow contract, amount and parties are untouched; no second escrow is
 * deployed. */
export function rescheduleBooking(bookingId: string, slotStartsAt: number, session: Session): Promise<BookingView> {
  return apiPost<BookingView>(`/bookings/${bookingId}/reschedule`, { slotStartsAt }, session.token);
}

/** A client releases their own still-unfunded hold. */
export function cancelHold(bookingId: string, session: Session): Promise<{ ok: true }> {
  return apiDelete<{ ok: true }>(`/bookings/${bookingId}/hold`, session.token);
}

export function lockDeposit(bookingId: string, session: Session, rebuild = false, anchorQuoteId?: number): Promise<LockResponse> {
  return apiPost<LockResponse>(`/bookings/${bookingId}/lock`, { rebuild, anchorQuoteId }, session.token);
}

export function fundDeposit(bookingId: string, session: Session, assertionToken?: string): Promise<FundResponse> {
  return apiPost<FundResponse>(`/bookings/${bookingId}/fund`, {}, session.token, { assertionToken });
}

/** `GET /bookings/:id` once, outside the poll -- what the booking screen
 * reads the moment a hold comes back, so a booking whose escrow was
 * already created (issue #5) or whose deploy history matters (issue #7) is
 * known before the client taps anything. */
export function getBooking(bookingId: string, session: Session): Promise<BookingView> {
  return apiGet<BookingView>(`/bookings/${bookingId}`, session.token);
}

/** Runs one chain reconcile for this booking and returns its updated view. */
export function reconcileBooking(bookingId: string, session: Session): Promise<BookingView> {
  return apiPost<BookingView>(`/bookings/${bookingId}/reconcile`, {}, session.token);
}

export function submitSignedTransaction(bookingId: string, signedXdr: string, session: Session): Promise<SubmitResponse> {
  return apiPost<SubmitResponse>(`/bookings/${bookingId}/submit`, { signedXdr }, session.token);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `fundDeposit`, retried a few times -- the Design Notes' own documented
 * alternative to polling for "the deploy is visible": Trustless Work's
 * build-fund step can only succeed once the just-submitted deploy
 * transaction has actually landed on Soroban (a few seconds after
 * submission, not instant), and nothing in the read API surfaces a
 * finer-grained "deployed but not yet funded" signal (the reconciler's own
 * lifecycle only ever starts at "funded").
 *
 * Review follow-up on the retry policy itself: `ESCROW_UNAVAILABLE` (a
 * transient Trustless Work outage) is always retried. `ESCROW_REJECTED`
 * (a real refusal) is only retried within the first 30 seconds after the
 * deploy was submitted -- the window where "the contract doesn't exist
 * yet" is the most likely explanation; past that, continuing to retry
 * would just mask a genuine, permanent refusal as a slow success. Any
 * other failure (`BOOKING_STATE`, a network drop, `401`) is rethrown
 * immediately, unretried.
 *
 * Issue #5 adds one more retryable code: `DEPOSIT_STATUS_UNAVAILABLE`, the
 * backend's own "the network could not be asked whether the fund you
 * already built has landed" -- nothing moved, so asking again is the whole
 * answer. `DEPOSIT_LANDED`, by contrast, is never retried: that one means
 * the money is already in, and the screen's job is to wait for the
 * confirmation, not to build a second fund.
 */
export async function fundDepositWithRetry(
  bookingId: string,
  session: Session,
  deploySubmittedAtMs: number,
  assertionToken?: string,
  attempts = 5,
  delayMs = 2500,
): Promise<FundResponse> {
  const REJECTED_RETRY_WINDOW_MS = 30_000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fundDeposit(bookingId, session, assertionToken);
    } catch (error) {
      const withinRejectedWindow = Date.now() - deploySubmittedAtMs < REJECTED_RETRY_WINDOW_MS;
      const retryable =
        error instanceof ApiError &&
        (error.code === "ESCROW_UNAVAILABLE" ||
          error.code === "DEPOSIT_STATUS_UNAVAILABLE" ||
          (error.code === "ESCROW_REJECTED" && withinRejectedWindow));
      if (!retryable || attempt === attempts) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
  // Unreachable -- the loop above always returns or throws.
  throw new Error("fundDepositWithRetry: exhausted attempts without returning or throwing");
}

/** Public shareable proof for a deployed booking -- no auth. */
export function useProof(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.proof(id),
    queryFn: () => apiGet<ProofResponse>(`/proof/${id}`),
    enabled: Boolean(id),
    retry: false,
  });
}

/** `GET /bookings/:id`, polled while the booking hasn't reached a terminal
 * `escrowState` yet -- the one place the UI learns "locked" actually
 * happened (never from a submit response, per the spec's own "Always"
 * rule). `refetchInterval` stays a short constant rather than a prop:
 * every caller of this hook wants the same "poll until reconciled"
 * behavior. */
const BOOKING_POLL_INTERVAL_MS = 2000;

export function useBooking(bookingId: string | undefined, session: Session | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.booking(bookingId, session?.walletAddress),
    queryFn: () => apiGet<BookingView>(`/bookings/${bookingId}`, session?.token),
    enabled: Boolean(bookingId && session) && (options.enabled ?? true),
    retry: false,
    // Review follow-up: stop polling once a terminal `escrowState` is seen
    // (unchanged) *and* once the last attempt errored (a 401, a dropped
    // connection, ...) -- `retry: false` only skips retrying that one
    // failed fetch, it does not stop `refetchInterval` from trying again
    // on schedule regardless of the last outcome.
    refetchInterval: (query) => pollWhile(!query.state.data?.escrowState && !query.state.error, BOOKING_POLL_INTERVAL_MS),
    refetchIntervalInBackground: false,
  });
}

// ---------------------------------------------------------------------------
// Story 3.5: the two-sided status panel. No actions live here yet (Stories
// 3.6/3.7), so both lists are plain queries -- no mutation, no
// `queryClient.setQueryData` to keep in sync with anything.
// ---------------------------------------------------------------------------

/** `GET /me/bookings` -- "My bookings": every booking the signed-in wallet
 * is the client on, across every provider. */
export function useMyBookings(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.bookings(session?.walletAddress),
    staleTime: STALE_TIMES.bookings,
    queryFn: () => apiGet<MyBookingsResponse>("/me/bookings", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

/** Issue #31: the signed-in wallet's own in-app event list (lock, release,
 * dispute, resolve) across every booking they are a party to, newest first. */
export function useMyEvents(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.events(session?.walletAddress),
    queryFn: () => apiGet<MyEventsResponse>("/me/events", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

/** `GET /me/provider/bookings` -- the provider panel's "Bookings" view. */
export function useProviderBookings(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.providerBookings(session?.walletAddress),
    staleTime: STALE_TIMES.bookings,
    queryFn: () => apiGet<ProviderBookingsResponse>("/me/provider/bookings", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

