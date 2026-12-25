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
// Saved shops: a client's personal list of shops they want to book again.
// ---------------------------------------------------------------------------

/** Save a shop for the signed-in client. */
export async function saveShop(providerProfileId: string, token: string): Promise<SaveShopResponse> {
  return apiPost<SaveShopResponse>(`/providers/${providerProfileId}/save`, {}, token);
}

/** Unsave a shop for the signed-in client. */
export async function unsaveShop(providerProfileId: string, token: string): Promise<UnsaveShopResponse> {
  return apiDelete<UnsaveShopResponse>(`/providers/${providerProfileId}/save`, token);
}

/** A client asks to be notified when the shop next offers a slot on a
 * given local date. The note is optional and capped client-side. */
export function joinWaitlist(
  providerProfileId: string,
  date: string,
  note: string | undefined,
  session: Session,
): Promise<{ ok: true }> {
  return apiPost<{ ok: true }>(
    `/providers/${providerProfileId}/waitlist`,
    { date, note: note || undefined },
    session.token,
  );
}

/** Check if a shop is saved by the signed-in client. */
export function useIsShopSaved(providerProfileId: string | undefined, session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.isShopSaved(providerProfileId, session?.walletAddress),
    queryFn: () => apiGet<IsShopSavedResponse>(`/providers/${providerProfileId}/saved`, session?.token),
    enabled: Boolean(providerProfileId && session),
    retry: false,
  });
}

/** List all saved shops for the signed-in client. */
export function useSavedShops(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.savedShops(session?.walletAddress),
    queryFn: () => apiGet<SavedShopsResponse>("/me/saved-shops", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

// ---------------------------------------------------------------------------
// Shop reports: clients report a shop to admins.
// ---------------------------------------------------------------------------

export function submitShopReport(providerId: string, reason: string, session: Session): Promise<ShopReportSubmitResponse> {
  return apiPost<ShopReportSubmitResponse>(`/providers/${providerId}/report`, { reason }, session.token);
}

export function getShopReportsForAdmin(session: Session): Promise<ShopReportsListResponse> {
  return apiGet<ShopReportsListResponse>("/admin/shop-reports", session.token);
}


/** Optimistic save/unsave (issue #272): the result is known immediately,
 * so the saved flag flips at once and rolls back if the server refuses. */
export function useSaveShop(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (providerProfileId: string) => saveShop(providerProfileId, session?.token ?? ""),
    onMutate: async (providerProfileId) => {
      const key = queryKeys.me.isShopSaved(providerProfileId, session?.walletAddress);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<IsShopSavedResponse>(key);
      queryClient.setQueryData<IsShopSavedResponse>(key, { isSaved: true } as IsShopSavedResponse);
      return { key, previous };
    },
    onError: (_error, _id, context) => {
      if (context) queryClient.setQueryData(context.key, context.previous);
    },
    onSettled: (_data, _error, providerProfileId) =>
      applyMutationInvalidations(queryClient, "saveShop", {
        wallet: session?.walletAddress,
        providerId: providerProfileId,
      }),
  });
}

export function useUnsaveShop(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (providerProfileId: string) => unsaveShop(providerProfileId, session?.token ?? ""),
    onMutate: async (providerProfileId) => {
      const key = queryKeys.me.isShopSaved(providerProfileId, session?.walletAddress);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<IsShopSavedResponse>(key);
      queryClient.setQueryData<IsShopSavedResponse>(key, { isSaved: false } as IsShopSavedResponse);
      return { key, previous };
    },
    onError: (_error, _id, context) => {
      if (context) queryClient.setQueryData(context.key, context.previous);
    },
    onSettled: (_data, _error, providerProfileId) =>
      applyMutationInvalidations(queryClient, "unsaveShop", {
        wallet: session?.walletAddress,
        providerId: providerProfileId,
      }),
  });
}
