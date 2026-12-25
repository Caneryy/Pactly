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

export function useCategories() {
  return useQuery({
    queryKey: queryKeys.categories(),
    staleTime: STALE_TIMES.categories,
    queryFn: () => apiGet<CategoriesResponse>("/categories"),
  });
}

export interface UseDiscoverProvidersOptions {
  /** Defaults to `true`. `DiscoverPage` sets this `false` while a
   * `?category=` slug in the URL has not yet been checked against the
   * loaded category list -- firing this query too early would fetch (and
   * briefly show) the unfiltered list before the real filter is known. */
  enabled?: boolean;
}

/** Builds `GET /providers`'s query string from every Story 3.2/3.3 filter
 * -- the one place a `DiscoverFiltersParams` becomes a URL, so
 * `useDiscoverProviders`'s query key and its actual request can never
 * drift apart. `format` is repeated (`?format=a&format=b`), matching the
 * backend's own `c.req.queries("format")` read. */
function buildProvidersPath(filters: DiscoverFiltersParams): string {
  const params = new URLSearchParams();
  if (filters.category) params.set("category", filters.category);
  if (filters.q) params.set("q", filters.q);
  for (const format of filters.formats ?? []) {
    params.append("format", format);
  }
  if (filters.minPrice !== undefined) params.set("minPrice", filters.minPrice);
  if (filters.maxPrice !== undefined) params.set("maxPrice", filters.maxPrice);
  if (filters.maxDepositBps !== undefined) params.set("maxDepositBps", String(filters.maxDepositBps));
  if (filters.when) params.set("when", filters.when);
  if (filters.sort) params.set("sort", filters.sort);
  const query = params.toString();
  return query ? `/providers?${query}` : "/providers";
}

/** `GET /providers[?category=&q=&format=&minPrice=&maxPrice=&maxDepositBps=&when=]`
 * -- the Discover list, no auth, no retry (an unknown category will not
 * become known by retrying; a genuine network failure is handled by the
 * page's own error state, not a silent background retry that would delay
 * it). */
export function useDiscoverProviders(filters: DiscoverFiltersParams, options: UseDiscoverProvidersOptions = {}) {
  return useQuery({
    queryKey: queryKeys.providers.list(filters),
    staleTime: STALE_TIMES.providers,
    queryFn: () => apiGet<ProvidersResponse>(buildProvidersPath(filters)),
    enabled: options.enabled ?? true,
    retry: false,
  });
}

/** `GET /providers/suggest?q=` -- Story 3.3's autocomplete. No auth, no
 * retry; disabled below the backend's own two-character minimum so a
 * one-character query never fires a request that would only come back
 * empty anyway. */
export function useProviderSuggestions(query: string) {
  const trimmed = query.trim();
  return useQuery({
    queryKey: queryKeys.providers.suggest(trimmed),
    queryFn: () => apiGet<SuggestResponse>(`/providers/suggest?q=${encodeURIComponent(trimmed)}`),
    enabled: trimmed.length >= 2,
    retry: false,
  });
}

/** The public `GET /providers/:id` view -- optional auth, no retry on a 404
 * (an unapproved/unknown id will not become approved by retrying). */
export function usePublicProviderProfile(id: string | undefined, token?: string) {
  return useQuery({
    queryKey: queryKeys.providers.profile(id, token),
    queryFn: () => apiGet<ProviderProfile>(`/providers/${id}`, token),
    enabled: Boolean(id),
    retry: false,
  });
}

/** Story 2.2: `GET /quote`'s indicative local-currency equivalent for a
 * USDC smallest-unit `amount` -- one query per distinct amount, so the
 * deposit, balance and total on the payment step each get their own quote.
 * A quote failure never blocks the flow (this story's own "Always" rule),
 * so this never retries past the backend's own 60s cache window and the
 * caller renders its own plain-sentence fallback on `isError`. */
export function useQuote(amount: string | undefined) {
  return useQuery({
    queryKey: queryKeys.quote(amount),
    queryFn: () => apiGet<QuoteResponse>(`/quote?amount=${amount}`),
    enabled: Boolean(amount),
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * The imperative quote read the booking screen uses when the figure it is
 * showing has aged out. `refresh: true` sends `?refresh=1`, which bypasses
 * the backend's own short cache so the amount the client confirms really is
 * the anchor's current one. A pure read: it never creates a hold or booking.
 */
export function getQuote(amount: string, refresh = false): Promise<QuoteResponse> {
  return apiGet<QuoteResponse>(`/quote?amount=${amount}${refresh ? "&refresh=1" : ""}`);
}


/** `GET /me/provider` -- the signed-in provider's own view, including
 * while unapproved. */
export function useOwnProviderProfile(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.provider(session?.walletAddress),
    staleTime: STALE_TIMES.ownProvider,
    queryFn: () => apiGet<ProviderProfile>("/me/provider", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

export interface ProviderRulesInput {
  priceAmount: string;
  depositRateBps: number;
  cancellationWindowHours: number;
  maxBookingDaysAhead: number | null;
  bufferMinutes: number;
  reminderTiming?: "day-before" | "same-morning";
}

/** Issue #152: silence/unsilence client reminder on one booking */
export async function silenceBookingReminder(
  bookingId: string,
  silenced: boolean,
  session?: Session,
): Promise<{ ok: boolean; silenced: boolean }> {
  return apiPost<{ ok: boolean; silenced: boolean }>(
    `/bookings/${bookingId}/silence-reminder`,
    { silenced },
    session?.token,
  );
}

export function useUpdateProviderRules(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProviderRulesInput) => apiPut<ProviderProfile>("/me/provider/rules", input, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
    },
  });
}

/** Issue #62: `PUT /me/provider/pause` -- the shop's own pause/resume of
 * new bookings (idempotent on the server; the response seeds the cache). */
export function useSetProviderBookingsPaused(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) => apiPut<ProviderProfile>("/me/provider/pause", { paused }, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
    },
  });
}

/** Issue #64: `PUT /me/provider/timezone` -- the shop's own IANA zone for
 * slot labels. Stored instants are untouched. */
export function useUpdateProviderTimezone(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (timezone: string) => apiPut<ProviderProfile>("/me/provider/timezone", { timezone }, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
    },
  });
}

/** Issue #65: `PUT /me/provider/breaks` -- replaces the shop's weekly
 * breaks; the response carries the pruned slot set too. */
export function useUpdateProviderBreaks(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (breaks: ProviderBreak[]) => apiPut<ProviderProfile>("/me/provider/breaks", { breaks }, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
    },
  });
}

export function useUpdateProviderAvailability(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    // `weekday` limits the save to that one day of the week; without it every
    // future slot is replaced.
    mutationFn: (input: { slots: number[]; weekday?: number }) =>
      apiPut<ProviderProfile>("/me/provider/availability", input, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
    },
  });
}

export function useClosedDates(session: Session | undefined) {
  return useQuery({
    queryKey: queryKeys.me.closedDates(session?.walletAddress),
    queryFn: () => apiGet<ClosedDatesResponse>("/me/provider/closed-dates", session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

export function useCloseDate(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (date: string) => apiPut<ClosedDatesResponse>(`/me/provider/closed-dates/${date}`, {}, session?.token),
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.me.closedDates(session?.walletAddress), result);
      applyMutationInvalidations(queryClient, "closeDate", { wallet: session?.walletAddress });
    },
  });
}

export function useReopenDate(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (date: string) => apiDelete<ClosedDatesResponse>(`/me/provider/closed-dates/${date}`, session?.token),
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.me.closedDates(session?.walletAddress), result);
      applyMutationInvalidations(queryClient, "reopenDate", { wallet: session?.walletAddress });
    },
  });
}

/** An approved shop's text edits. The response keeps the original price and
 * deposit, so the form can show what stayed frozen. */
export function useUpdateProviderProfile(session: Session | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProviderProfileEditInput) => apiPut<ProviderProfile>("/me/provider/profile", input, session?.token),
    onSuccess: (profile) => {
      queryClient.setQueryData(queryKeys.me.provider(session?.walletAddress), profile);
      applyMutationInvalidations(queryClient, "updateProviderProfile", { wallet: session?.walletAddress });
    },
  });
}

/** `POST /me/provider/availability/close-date` -- closes one local calendar
 * date: its unpaid holds are released (no deposit is taken from those
 * clients) and its open slots are removed. A funded booking is never
 * released; the response names it in `needsResolution`. */
export function closeProviderDate(
  date: string,
  session: Session,
  endDate: string = date,
  tzOffsetMinutes = new Date().getTimezoneOffset(),
): Promise<CloseProviderDateResponse> {
  return apiPost<CloseProviderDateResponse>(
    "/me/provider/availability/close-date",
    { date, endDate, tzOffsetMinutes },
    session.token,
  );
}

