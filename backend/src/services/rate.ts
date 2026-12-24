/**
 * `GET /rate`: the local-currency price of one USDC, so the frontend can
 * show every amount in TRY without ever naming USDC. Derived from the
 * anchor's own SEP-38 indicative price for exactly 1 USDC
 * (`fetchIndicativePrice({ amount: "10000000" })` -- 7 decimals), never a
 * hard-coded rate (NFR12); the currency is whatever the anchor advertises,
 * which for this anchor is TRY.
 *
 * Cached in-process for 60 seconds, and (when a {@link AnchorCacheStore}
 * is supplied) persisted in the `cache_entries` table so a server restart
 * or a second process over the same DB still serves the cached rate.
 * When the anchor is unreachable the last good rate is served (with its
 * original `quotedAt`, so a caller can see it is stale) rather than
 * failing the whole page; only with no good value ever fetched does this
 * throw {@link RateUnavailableError}.
 */
import { fetchIndicativePrice, type Sep38FetchLike } from "../anchor/sep38.js";
import type { AnchorCacheStore } from "../cache/store.js";

/** 1 USDC in smallest units (7 decimals). */
const ONE_USDC = "10000000";
const RATE_CACHE_TTL_MS = 60_000;
/** Serve a stale rate for up to five minutes while a background refresh
 * is attempted. */
const RATE_MAX_STALE_MS = 5 * 60_000;

export class RateUnavailableError extends Error {
  constructor(message = "The exchange rate is unavailable right now.") {
    super(message);
    this.name = "RateUnavailableError";
  }
}

export interface TryRate {
  /** Local currency per 1 USDC, a plain decimal string (e.g. `"41.20"`). */
  rate: string;
  /** The anchor's advertised fiat currency -- `"TRY"`. */
  currency: string;
  decimals: number;
  /** Epoch seconds the underlying price was fetched at. */
  quotedAt: number;
}

/** The rate plus the fetch timestamp the route needs for the `Age`
 * response header. */
export interface GetTryRateResult {
  value: TryRate;
  /** Epoch milliseconds when the underlying price was fetched. */
  fetchedAtMs: number;
  /** `true` when the returned value was served from a stale cache entry. */
  stale: boolean;
}

export interface GetTryRateOptions {
  fetchImpl?: Sep38FetchLike;
  /** Epoch milliseconds -- defaults to `Date.now()`. */
  now?: () => number;
  /** DB-backed cache store. When provided, lookups hit the `cache_entries`
   * table (mirrored in memory); when omitted, the module-level in-memory
   * cache is used instead. */
  store?: AnchorCacheStore;
}

let cached: { value: TryRate; fetchedAtMs: number } | undefined;

function isValidRate(value: TryRate): boolean {
  // Reject clearly invalid values (e.g. a zero rate) from replacing a good entry.
  return value.rate !== "0" && value.rate !== "" && Number(value.rate) > 0;
}

export async function getTryRate(options: GetTryRateOptions = {}): Promise<GetTryRateResult> {
  const nowMs = options.now ? options.now() : Date.now();
  const store = options.store;

  // DB-backed cache path.
  if (store) {
    const key = "rate";
    const lookup = store.lookup(key, nowMs);
    if (lookup && !lookup.stale) {
      const value: TryRate = JSON.parse(lookup.value);
      return { value, fetchedAtMs: nowMs - lookup.ageMs, stale: false };
    }
    if (lookup && lookup.stale) {
      const value: TryRate = JSON.parse(lookup.value);
      if (!store.refreshing(key)) {
        store.beginRefresh(key);
        void refreshRateBackground(key, options, store, nowMs);
      }
      return { value, fetchedAtMs: nowMs - lookup.ageMs, stale: true };
    }
    // Expired or missing: block on refresh.
    const fetched = await refreshRate(key, options, store, nowMs);
    if (fetched) return fetched;
    // Refresh failed and no entry at all: fall through to module cache / error.
  }

  // Module-level in-memory cache (no store provided, or store had nothing).
  if (cached && nowMs - cached.fetchedAtMs < RATE_CACHE_TTL_MS) {
    return { value: cached.value, fetchedAtMs: cached.fetchedAtMs, stale: false };
  }
  try {
    const price = await fetchIndicativePrice(
      { amount: ONE_USDC },
      { fetchImpl: options.fetchImpl, now: options.now, forceRefresh: true },
    );
    const value: TryRate = {
      rate: price.fiat.amount,
      currency: price.fiat.currency,
      decimals: price.fiat.decimals,
      quotedAt: price.quotedAt,
    };
    if (!isValidRate(value)) throw new Error("invalid rate");
    cached = { value, fetchedAtMs: nowMs };
    if (store) {
      store.store(`rate`, JSON.stringify(value), RATE_CACHE_TTL_MS, RATE_MAX_STALE_MS, nowMs);
    }
    return { value, fetchedAtMs: nowMs, stale: false };
  } catch (error) {
    if (cached) {
      return { value: cached.value, fetchedAtMs: cached.fetchedAtMs, stale: true };
    }
    throw new RateUnavailableError(
      `Could not fetch the exchange rate: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function refreshRate(
  key: string,
  options: GetTryRateOptions,
  store: AnchorCacheStore,
  nowMs: number,
): Promise<GetTryRateResult | undefined> {
  try {
    const price = await fetchIndicativePrice(
      { amount: ONE_USDC },
      { fetchImpl: options.fetchImpl, now: options.now, forceRefresh: true },
    );
    const value: TryRate = {
      rate: price.fiat.amount,
      currency: price.fiat.currency,
      decimals: price.fiat.decimals,
      quotedAt: price.quotedAt,
    };
    if (!isValidRate(value)) return undefined;
    store.store(key, JSON.stringify(value), RATE_CACHE_TTL_MS, RATE_MAX_STALE_MS, nowMs);
    store.endRefresh(key);
    return { value, fetchedAtMs: nowMs, stale: false };
  } catch {
    store.endRefresh(key);
    return undefined;
  }
}

function refreshRateBackground(
  key: string,
  options: GetTryRateOptions,
  store: AnchorCacheStore,
  nowMs: number,
): void {
  void refreshRate(key, options, store, nowMs).catch(() => {
    store.endRefresh(key);
  });
}

/** Test-only: clears the cache so each test starts fresh. */
export function resetRateCacheForTests(): void {
  cached = undefined;
}
