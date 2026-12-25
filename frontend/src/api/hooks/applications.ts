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
// Story 4.1/4.2: "List your shop" -- the wallet's own application, the
// submit, and the admin queue.
// ---------------------------------------------------------------------------


/** `null` means "signed in, never applied" -- the form's own starting
 * state, not an error. */
export function useOwnProviderApplication(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.application(session?.walletAddress),
    queryFn: async () => {
      try {
        const response = await apiGet<OwnProviderApplicationResponse>("/me/provider/application", session?.token);
        return response.application;
      } catch (error) {
        if (error instanceof ApiError && error.code === "NO_APPLICATION") {
          return null;
        }
        throw error;
      }
    },
    enabled: Boolean(session),
    retry: false,
  });
}

export function useSubmitProviderApplication(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProviderApplicationInput) =>
      apiPost<OwnProviderApplicationResponse>("/me/provider/application", input, session?.token),
    onSuccess: (response) => {
      queryClient.setQueryData(queryKeys.me.application(session?.walletAddress), response.application);
      // Applying creates the (unapproved) profile -- the panel's own query
      // must not keep serving a cached NOT_A_PROVIDER.
      applyMutationInvalidations(queryClient, "submitProviderApplication", { wallet: session?.walletAddress });
    },
  });
}

export function useUpdateProviderApplication(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProviderApplicationInput) =>
      apiPut<OwnProviderApplicationResponse>("/me/provider/application", input, session?.token),
    onSuccess: (response) => {
      queryClient.setQueryData(queryKeys.me.application(session?.walletAddress), response.application);
      // The same fields live on the unapproved profile; its cached view must
      // reflect the correction (location included) without re-approving it.
      applyMutationInvalidations(queryClient, "updateProviderApplication", { wallet: session?.walletAddress });
    },
  });
}

/** Live deposit preview for the application form: price + rate in, escrow
 * asset amount out. Pure read, never submits the application itself. */
export function useApplicationDepositPreview(
  session: Session | undefined,
  input: DepositPreviewInput | undefined,
) {
  return useQuery({
    queryKey: queryKeys.me.depositPreview(session?.walletAddress, input?.priceAmount, input?.depositRateBps),
    queryFn: () => apiPost<DepositPreviewResponse>("/me/provider/application/deposit-preview", input, session?.token),
    enabled: Boolean(session && input?.priceAmount && Number.isInteger(input.depositRateBps)),
    retry: false,
  });
}

export function useAdminApplications(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.admin.applications(session?.walletAddress),
    queryFn: () => apiGet<AdminApplicationsResponse>("/admin/applications", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

export function decideProviderApplication(
  id: string,
  outcome: ProviderApplicationOutcome,
  session: Session,
  reason?: string,
): Promise<{ application: AdminProviderApplication }> {
  return apiPost<{ application: AdminProviderApplication }>(`/admin/applications/${id}/decide`, { outcome, reason }, session.token);
}

/** Sets the admin-only note on a pending application; an empty note clears it. */
export function saveProviderApplicationNote(
  id: string,
  note: string,
  session: Session,
): Promise<{ application: AdminProviderApplication }> {
  return apiPut<{ application: AdminProviderApplication }>(`/admin/applications/${id}/note`, { note }, session.token);
}

