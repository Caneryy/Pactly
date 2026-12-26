/** Issue #272: the one query-key factory. No query key is written inline
 * anywhere else; every key is produced here, grouped by resource.
 * Session-scoped keys include the wallet address so one user's cached data
 * can never be shown to another after a wallet switch. */
import type { DiscoverFiltersParams } from "./types";

export const queryKeys = {
  categories: () => ["categories"] as const,
  providers: {
    all: () => ["providers"] as const,
    list: (filters: DiscoverFiltersParams) => ["providers", "list", filters] as const,
    suggest: (query: string) => ["providers", "suggest", query] as const,
    profile: (id: string | undefined, walletOrToken?: string) =>
      ["providers", "profile", id, walletOrToken] as const,
  },
  quote: (amount: string | undefined) => ["quote", amount] as const,
  rate: () => ["rate"] as const,
  proof: (id: string | undefined) => ["proof", id] as const,
  me: {
    provider: (wallet: string | undefined) => ["me", "provider", wallet] as const,
    closedDates: (wallet: string | undefined) => ["me", "provider", "closed-dates", wallet] as const,
    bookings: (wallet: string | undefined) => ["me", "bookings", wallet] as const,
    events: (wallet: string | undefined) => ["me", "events", wallet] as const,
    providerBookings: (wallet: string | undefined) => ["me", "provider", "bookings", wallet] as const,
    cashOut: (wallet: string | undefined) => ["me", "provider", "cash-out", wallet] as const,
    cashOutBalance: (wallet: string | undefined) =>
      ["me", "provider", "cash-out", wallet, "balance"] as const,
    cashOuts: (wallet: string | undefined) => ["me", "provider", "cash-out", wallet, "list"] as const,
    application: (wallet: string | undefined) => ["me", "provider", "application", wallet] as const,
    depositPreview: (wallet: string | undefined, priceAmount?: string, depositRateBps?: number) =>
      ["me", "provider", "application", "deposit-preview", wallet, priceAmount, depositRateBps] as const,
    insights: (wallet: string | undefined) => ["me", "provider", "insights", wallet] as const,
    weekTotals: (wallet: string | undefined) =>
      ["me", "provider", "insights", wallet, "week-totals"] as const,
    verifiedSessions: (wallet: string | undefined) =>
      ["me", "provider", "insights", wallet, "verified-sessions"] as const,
    savedShops: (wallet: string | undefined) => ["saved-shops", wallet] as const,
    isShopSaved: (providerId: string | undefined, wallet: string | undefined) =>
      ["saved-shops", "check", providerId, wallet] as const,
  },
  booking: (bookingId: string | undefined, wallet?: string) =>
    ["bookings", bookingId, wallet] as const,
  admin: {
    disputes: (wallet: string | undefined) => ["admin", "disputes", wallet] as const,
    applications: (wallet: string | undefined) => ["admin", "applications", wallet] as const,
  },
} as const;

/** Default stale times per resource (ms), rather than the library default. */
export const STALE_TIMES = {
  categories: 5 * 60_000,
  providers: 30_000,
  providerProfile: 30_000,
  quote: 60_000,
  rate: 60_000,
  proof: 15_000,
  ownProvider: 30_000,
  bookings: 10_000,
  events: 15_000,
  cashOut: 15_000,
  application: 30_000,
  admin: 15_000,
  savedShops: 30_000,
  insights: 60_000,
} as const;

/** Polling helper: interval only while `active` and the tab is visible.
 * TanStack Query already pauses refetchInterval in background tabs when
 * `refetchIntervalInBackground` is false (the default); this makes the
 * stop condition explicit at the call site. */
export function pollWhile(active: boolean, intervalMs: number): number | false {
  return active ? intervalMs : false;
}
