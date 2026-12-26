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
type StartCashOutIdentityResult = T.StartCashOutIdentityResult;
type CashOutView = T.CashOutView;
type DepositWeekTotals = T.DepositWeekTotals;
type VerifiedSessionsResponse = T.VerifiedSessionsResponse;

// ---------------------------------------------------------------------------
// Issue #1 (Story 2.3): provider cash-out. The balance and the list are
// cached queries; start/submit are imperative because each waits on a
// wallet signature.
// ---------------------------------------------------------------------------


export function useCashOutBalance(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.cashOutBalance(session?.walletAddress),
    queryFn: () => apiGet<CashOutBalance>("/me/provider/cash-out/balance", session?.token),
    enabled: Boolean(session),
  });
}

export function useCashOuts(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.cashOuts(session?.walletAddress),
    queryFn: () => apiGet<CashOutsResponse>("/me/provider/cash-outs", session?.token),
    enabled: Boolean(session),
  });
}

export function requestCashOutAnchorChallenge(session: Session): Promise<AnchorChallengeResponse> {
  return apiPost<AnchorChallengeResponse>("/me/provider/anchor/challenge", {}, session.token);
}

export function verifyCashOutAnchorChallenge(signedXdr: string, session: Session): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>("/me/provider/anchor/verify", { signedXdr }, session.token);
}

export function startCashOut(amount: string, session: Session): Promise<StartCashOutIdentityResult | StartCashOutResponse> {
  return apiPostNeedsIdentity<StartCashOutIdentityResult | StartCashOutResponse>("/me/provider/cash-out", { amount }, session.token);
}

export function submitCashOut(cashOutId: string, signedXdr: string, session: Session): Promise<CashOutView> {
  return apiPost<CashOutView>(`/me/provider/cash-out/${encodeURIComponent(cashOutId)}/submit`, { signedXdr }, session.token);
}

export function getCashOut(cashOutId: string, session: Session): Promise<CashOutView> {
  return apiGet<CashOutView>(`/me/provider/cash-out/${encodeURIComponent(cashOutId)}`, session.token);
}

// ---------------------------------------------------------------------------
// Issue #258: SEP-12 customer identity fields for provider cash-out.
// ---------------------------------------------------------------------------

export function getCashOutIdentity(session: Session): Promise<CustomerIdentityResult> {
  return apiGet<CustomerIdentityResult>("/me/provider/cash-out/identity", session.token);
}

export function submitCashOutIdentity(
  amount: string,
  fields: Record<string, string>,
  session: Session,
): Promise<StartCashOutIdentityResult | StartCashOutResponse> {
  return apiPostNeedsIdentity<StartCashOutIdentityResult | StartCashOutResponse>(
    "/me/provider/cash-out/identity",
    { amount, fields },
    session.token,
  );
}
