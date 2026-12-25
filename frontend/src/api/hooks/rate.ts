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
// Anchor local-currency rate. End users never see the escrow asset.
// ---------------------------------------------------------------------------

export interface TryRate {
  /** Local currency units per 1 USDC, decimal string. */
  rate: string;
  /** `true` while `GET /rate` has not answered (or failed) and the built-in
   * constant is in use -- callers prefix such amounts with "≈". */
  isFallback: boolean;
  currency: string;
  decimals: number;
  /** UTC epoch seconds, absent on fallback. */
  quotedAt?: number;
}

const FALLBACK_TRY_RATE: TryRate = {
  rate: "",
  isFallback: true,
  currency: "",
  decimals: 0,
};

/** `GET /rate`, cached for a minute, one retry. Never throws to the
 * caller: a failure (or the endpoint not existing yet) falls back to
 * `FALLBACK_TRY_PER_USDC` with `isFallback: true`, so a rate outage can
 * never blank an amount. */
export function useTryRate(): TryRate {
  const query = useQuery({
    queryKey: queryKeys.rate(),
    queryFn: () => apiGet<RateResponse>("/rate"),
    staleTime: 60_000,
    retry: 1,
    select: (data): TryRate => {
      if (
        typeof data?.rate !== "string"
        || !/^\d+(\.\d+)?$/.test(data.rate)
        || Number(data.rate) <= 0
        || typeof data.currency !== "string"
        || data.currency.trim() === ""
        || !Number.isInteger(data.decimals)
        || data.decimals < 0
        || data.decimals > 7
      ) {
        return FALLBACK_TRY_RATE;
      }
      return {
        rate: data.rate,
        isFallback: false,
        currency: data.currency.trim(),
        decimals: data.decimals,
        quotedAt: data.quotedAt,
      };
    },
  });
  return query.data ?? FALLBACK_TRY_RATE;
}

