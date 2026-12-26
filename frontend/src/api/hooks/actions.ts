import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPost, apiPostNeedsIdentity, apiPut, ApiError } from "../client";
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
type BalanceSwapBuildResponse = T.BalanceSwapBuildResponse;
type BalanceSwapConvertibleAssetsResponse = T.BalanceSwapConvertibleAssetsResponse;
type BalanceSwapSubmitResponse = T.BalanceSwapSubmitResponse;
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
type CustomerIdentityResult = T.CustomerIdentityResult;
type LocalDepositView = T.LocalDepositView;
type OpenLocalDepositResponse = T.OpenLocalDepositResponse;
type NeedsIdentityResult = T.NeedsIdentityResult;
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
// Story 3.6: appointment completion, release and resolution. Each action
// builds an unsigned XDR the caller still has to sign and submit (3.4's own
// `signXdr` + `submitSignedTransaction` pair) -- these stay plain async
// functions, the same reasoning `lockDeposit`/`fundDeposit` above already
// follow: the caller drives a multi-step flow (build -> sign -> submit),
// which a single `useMutation` cannot express as cleanly as an imperative
// call `BookingCard.tsx` awaits step by step.
// ---------------------------------------------------------------------------

export function completeAppointment(bookingId: string, session: Session): Promise<ActionResponse> {
  return apiPost<ActionResponse>(`/bookings/${bookingId}/complete`, {}, session.token);
}

export function approveAppointment(bookingId: string, session: Session): Promise<ActionResponse> {
  return apiPost<ActionResponse>(`/bookings/${bookingId}/approve`, {}, session.token);
}

export function releaseDeposit(bookingId: string, session: Session, assertionToken: string): Promise<ActionResponse> {
  return apiPost<ActionResponse>(`/bookings/${bookingId}/release`, {}, session.token, { assertionToken });
}

/** Builds the unsigned start-dispute XDR and, in the same response, the
 * booking policy's own suggested outcome -- the caller shows that sentence
 * *before* ever asking for a signature (EXPERIENCE.md: "Cancelling and
 * resolution" -- policy guidance stated first, chain state kept separate).
 * Building this XDR has no on-chain effect by itself; nothing moves unless
 * the caller goes on to sign and submit it. */
export function openDispute(
  bookingId: string,
  reason: DisputeReason,
  session: Session,
  assertionToken: string,
): Promise<OpenDisputeResponse> {
  return apiPost<OpenDisputeResponse>(`/bookings/${bookingId}/dispute`, { reason }, session.token, { assertionToken });
}

/** Pactly's own dispute-resolver signature -- only ever callable by the
 * admin wallet that is also `TRUSTLESS_WORK_PLATFORM_ADDRESS` (the backend
 * enforces this; `ResolutionsPage.tsx` just calls it and shows whatever
 * comes back, including a `403 NOT_DISPUTE_RESOLVER`). */
export function resolveDispute(
  bookingId: string,
  outcome: DisputeOutcome,
  session: Session,
  assertionToken: string,
  /** Issue #245: the two sides of a split, as smallest-unit integer strings. */
  split?: { clientAmount: string; providerAmount: string },
): Promise<ResolveDisputeResponse> {
  return apiPost<ResolveDisputeResponse>(
    `/admin/bookings/${bookingId}/resolve`,
    split === undefined ? { outcome } : { outcome, ...split },
    session.token,
    { assertionToken },
  );
}

/** `GET /admin/disputes` -- the admin "Resolutions" list. No retry: a
 * `404 NOT_ADMIN` will not become true by retrying the same wallet. */
export function useAdminDisputes(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.admin.disputes(session?.walletAddress),
    queryFn: () => apiGet<AdminDisputesResponse>("/admin/disputes", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

// ---------------------------------------------------------------------------
// Story 3.7: paying the balance before the session. Two independent paths
// (AD-3: neither ever touches escrow) -- `buildBalancePayment`/
// `submitBalancePayment` are the client's own build -> sign -> submit pair
// (same imperative-function shape as `lockDeposit`/`fundDeposit`/
// `submitSignedTransaction` above, for the same reason: the caller drives a
// multi-step flow no single `useMutation` expresses as cleanly);
// `markBalancePaidCash` is the provider's own one-step record.
// ---------------------------------------------------------------------------

export function buildBalancePayment(bookingId: string, session: Session): Promise<BalancePaymentBuildResponse> {
  return apiPost<BalancePaymentBuildResponse>(`/bookings/${bookingId}/balance/pay`, {}, session.token);
}

export function submitBalancePayment(bookingId: string, signedXdr: string, session: Session): Promise<BalancePaymentSubmitResponse> {
  return apiPost<BalancePaymentSubmitResponse>(`/bookings/${bookingId}/balance/submit`, { signedXdr }, session.token);
}

/** Issue #257: quotes a strict-receive path payment that converts an asset
 * the client holds into USDC equal to the booking's missing balance. The
 * caller drives this build -> sign -> submit pair, just like
 * `buildBalancePayment`/`submitBalancePayment`. */
export function listBalanceSwapAssets(bookingId: string, session: Session): Promise<BalanceSwapConvertibleAssetsResponse> {
  return apiGet<BalanceSwapConvertibleAssetsResponse>(`/bookings/${bookingId}/balance/swap/convertible-assets`, session.token);
}

export function buildBalanceSwap(
  bookingId: string,
  sourceAssets: Array<{ code: string; issuer: string }>,
  session: Session,
  assertionToken: string,
): Promise<BalanceSwapBuildResponse> {
  return apiPost<BalanceSwapBuildResponse>(`/bookings/${bookingId}/balance/swap`, { sourceAssets }, session.token, { assertionToken });
}

export function submitBalanceSwap(bookingId: string, signedXdr: string, session: Session): Promise<BalanceSwapSubmitResponse> {
  return apiPost<BalanceSwapSubmitResponse>(`/bookings/${bookingId}/balance/swap/submit`, { signedXdr }, session.token);
}

/** The shop declines an unlocked hold on its own slot. */
/** The opener takes back an unresolved dispute, leaving the deposit where
 * it was. A dispute that was already resolved is refused by the server. */
export function withdrawDispute(
  bookingId: string,
  session: Session,
): Promise<{ escrowState: "locked" | "disputed"; withdrawnAt: number | null }> {
  return apiPost<{ escrowState: "locked" | "disputed"; withdrawnAt: number | null }>(
    `/bookings/${bookingId}/dispute/withdraw`,
    {},
    session.token,
  );
}

/** A client's verified review of a released booking (Issue #3). */
export function createBookingReview(
  bookingId: string,
  rating: number,
  comment: string,
  session: Session,
): Promise<{ review: ProviderReview }> {
  return apiPost<{ review: ProviderReview }>(`/bookings/${bookingId}/review`, { rating, comment }, session.token);
}

export function declineHold(bookingId: string, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(`/bookings/${bookingId}/decline`, {}, session.token);
}

export function markBalancePaidCash(bookingId: string, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(`/bookings/${bookingId}/balance/mark-cash`, {}, session.token);
}

export function markBookingArrived(bookingId: string, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(`/bookings/${bookingId}/arrived`, {}, session.token);
}

/** Issue #147: the client changes their intake answers while the booking is
 * still a hold. Answers are keyed by question id; a question left out keeps
 * its current answer. Refused `409 INTAKE_LOCKED` once the deposit is
 * locked, and `400 INVALID_INTAKE_ANSWERS` for a blank required answer. */
export function updateIntakeAnswers(
  bookingId: string,
  answers: Record<string, string>,
  session: Session,
): Promise<{ intakeAnswers: IntakeAnswer[] }> {
  return apiPut<{ intakeAnswers: IntakeAnswer[] }>(`/bookings/${bookingId}/intake`, { answers }, session.token);
}

/** Issue #149: the shop corrects a cancelled booking's recorded in-person
 * balance, once. `amount` is an integer string in the asset's smallest
 * unit. Refused `409 ALREADY_CORRECTED` on a second try. */
export function correctInPersonBalance(
  bookingId: string,
  amount: string,
  session: Session,
): Promise<{ inPersonBalance: InPersonBalance }> {
  return apiPost<{ inPersonBalance: InPersonBalance }>(
    `/bookings/${bookingId}/balance/in-person/correct`,
    { amount },
    session.token,
  );
}

// ---------------------------------------------------------------------------
// Issue #77: shop late note on a locked booking.
// ---------------------------------------------------------------------------

export interface LateNoteResponse {
  lateNote: string | null;
}

export function getLateNote(bookingId: string, session: Session): Promise<LateNoteResponse> {
  return apiGet<LateNoteResponse>(`/bookings/${bookingId}/late-note`, session.token);
}

export function setLateNote(bookingId: string, lateNote: string | null, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(`/bookings/${bookingId}/late-note`, { lateNote }, session.token);
}

// ---------------------------------------------------------------------------
// Story 2.4: local-currency deposit. Imperative like lock/fund -- each
// step waits on a wallet signature, so these are plain async functions.
// ---------------------------------------------------------------------------

export function requestAnchorChallenge(bookingId: string, session: Session): Promise<AnchorChallengeResponse> {
  return apiPost<AnchorChallengeResponse>(`/bookings/${bookingId}/anchor/challenge`, {}, session.token);
}

export function verifyAnchorChallenge(bookingId: string, signedXdr: string, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(`/bookings/${bookingId}/anchor/verify`, { signedXdr }, session.token);
}

export function openLocalDeposit(
  bookingId: string,
  session: Session,
  quote?: QuoteResponse,
): Promise<OpenLocalDepositResponse> {
  return apiPostNeedsIdentity<OpenLocalDepositResponse>(
    `/bookings/${bookingId}/deposit/local`,
    quote ? { quote } : {},
    session.token,
  );
}

export function submitLocalDepositTrustline(
  bookingId: string,
  signedXdr: string,
  session: Session,
  quote?: QuoteResponse,
): Promise<OpenLocalDepositResponse> {
  return apiPostNeedsIdentity<OpenLocalDepositResponse>(
    `/bookings/${bookingId}/deposit/local/trustline`,
    { signedXdr, quote },
    session.token,
  );
}

export function openInteractiveLocalDeposit(
  bookingId: string,
  session: Session,
  quote?: QuoteResponse,
): Promise<OpenLocalDepositResponse> {
  return apiPostNeedsIdentity<OpenLocalDepositResponse>(
    `/bookings/${bookingId}/deposit/local/interactive`,
    quote ? { quote } : {},
    session.token,
  );
}

export function retryLocalDeposit(bookingId: string, session: Session): Promise<OpenLocalDepositResponse> {
  return apiPostNeedsIdentity<OpenLocalDepositResponse>(
    `/bookings/${bookingId}/deposit/local/retry`,
    {},
    session.token,
  );
}

export function getLocalDeposit(bookingId: string, session: Session): Promise<LocalDepositView> {
  return apiGet<LocalDepositView>(`/bookings/${bookingId}/deposit/local`, session.token);
}

export function simulateLocalDeposit(bookingId: string, session: Session): Promise<LocalDepositView> {
  return apiPost<LocalDepositView>(`/bookings/${bookingId}/deposit/local/simulate`, {}, session.token);
}

// ---------------------------------------------------------------------------
// Issue #258: SEP-12 customer identity fields for local-currency deposits.
// ---------------------------------------------------------------------------

export function getLocalDepositIdentity(
  bookingId: string,
  session: Session,
): Promise<CustomerIdentityResult> {
  return apiGet<CustomerIdentityResult>(`/bookings/${bookingId}/deposit/local/identity`, session.token);
}

export function submitLocalDepositIdentity(
  bookingId: string,
  fields: Record<string, string>,
  session: Session,
): Promise<NeedsIdentityResult | LocalDepositView | OpenLocalDepositResponse> {
  return apiPostNeedsIdentity<NeedsIdentityResult | LocalDepositView | OpenLocalDepositResponse>(
    `/bookings/${bookingId}/deposit/local/identity`,
    { fields },
    session.token,
  );
}
