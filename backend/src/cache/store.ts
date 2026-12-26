/**
 * Issue #259: a DB-backed, stale-while-revalidate cache for anchor
 * discovery and price data.
 *
 * Every entry lives in the `cache_entries` table (keyed by a namespaced
 * string) and is mirrored in an in-memory `Map` so long-running servers
 * never touch SQLite for a hit. A lookup classifies each entry as fresh,
 * stale (serve immediately and coalesce one background refresh), or
 * expired (block on refresh). Failed refreshes keep serving the stale
 * value; invalid values never replace a good one; clock moving backwards
 * is treated as fresh rather than expired.
 *
 * Migration `0010_cache_entries.ts` creates the `cache_entries` table; this
 * module only reads and writes it.
 */

import type { Database } from "better-sqlite3";

/** A cached entry's payload, stored as JSON in the `value` column. */
export interface StoredEntry {
  key: string;
  /** JSON-serialised cached value. */
  value: string;
  /** Epoch milliseconds when the value was fetched. */
  fetchedAtMs: number;
  /** How long the value is considered fresh, in milliseconds. */
  freshForMs: number;
  /** How long past freshness the value may still be served stale, in ms. */
  maxStaleMs: number;
}

/** The result of {@link AnchorCacheStore.lookup}. */
export interface CacheLookup {
  /** The cached JSON value. */
  value: string;
  /** `true` when past the freshness window but still within max-stale:
   * serve it, but refresh in the background. */
  stale: boolean;
  /** Milliseconds since the value was fetched (0 if the clock moved
   * backwards). */
  ageMs: number;
}

/** The store's public surface. Each anchor module calls `lookup` to read
 * and `store` to write, using `beginRefresh`/`endRefresh` to coalesce
 * concurrent stale hits into a single background refresh. */
export interface CacheStore {
  /** Look up `key`: fresh hit, stale hit, or `undefined` when expired /
   * missing. */
  lookup(key: string, nowMs: number): CacheLookup | undefined;
  /** Persist a freshly fetched value, overwriting any prior entry. */
  store(
    key: string,
    value: string,
    freshForMs: number,
    maxStaleMs: number,
    nowMs: number,
  ): void;
  /** `true` when a background refresh is already in flight for `key`. */
  refreshing(key: string): boolean;
  /** Mark `key` as being refreshed (coalesces concurrent stale hits). */
  beginRefresh(key: string): void;
  /** Clear the refreshing mark after a background refresh completes. */
  endRefresh(key: string): void;
  /** Drop every key whose namespace starts with `prefix` (used when the
   * anchor domain or signing key changes). */
  invalidatePrefix(prefix: string): void;
}

interface EntryRow {
  key: string;
  value: string;
  fetched_at_ms: number;
  fresh_for_ms: number;
  max_stale_ms: number;
}

/**
 * A DB-backed cache with an in-memory front layer.
 *
 * The `sqlite` handle must already be migrated (the `cache_entries` table
 * exists) -- this module never creates tables. All writes are synchronous
 * against SQLite; the in-memory `Map` is populated on construction from
 * the table and updated on every `store`.
 */
export class AnchorCacheStore implements CacheStore {
  private readonly sqlite: Database;
  private readonly memory = new Map<string, StoredEntry>();
  private readonly refreshingKeys = new Set<string>();

  constructor(sqlite: Database) {
    this.sqlite = sqlite;
    this.load();
  }

  private load(): void {
    const rows = this.sqlite
      .prepare(`SELECT key, value, fetched_at_ms, fresh_for_ms, max_stale_ms FROM cache_entries`)
      .all() as EntryRow[];
    for (const row of rows) {
      this.memory.set(row.key, {
        key: row.key,
        value: row.value,
        fetchedAtMs: row.fetched_at_ms,
        freshForMs: row.fresh_for_ms,
        maxStaleMs: row.max_stale_ms,
      });
    }
  }

  lookup(key: string, nowMs: number): CacheLookup | undefined {
    const entry = this.memory.get(key);
    if (!entry) return undefined;

    // The clock may move backwards: never treat a future fetch time as
    // expired -- clamp the age to zero instead.
    const ageMs = Math.max(0, nowMs - entry.fetchedAtMs);
    const stale = ageMs >= entry.freshForMs;
    const expired = ageMs >= entry.freshForMs + entry.maxStaleMs;
    if (expired) return undefined;

    return { value: entry.value, stale, ageMs };
  }

  store(key: string, value: string, freshForMs: number, maxStaleMs: number, nowMs: number): void {
    const entry: StoredEntry = { key, value, fetchedAtMs: nowMs, freshForMs, maxStaleMs };
    this.memory.set(key, entry);
    this.sqlite
      .prepare(
        `INSERT OR REPLACE INTO cache_entries (key, value, fetched_at_ms, fresh_for_ms, max_stale_ms) VALUES (?, ?, ?, ?, ?)`
      )
      .run(key, value, nowMs, freshForMs, maxStaleMs);
  }

  refreshing(key: string): boolean {
    return this.refreshingKeys.has(key);
  }

  beginRefresh(key: string): void {
    this.refreshingKeys.add(key);
  }

  endRefresh(key: string): void {
    this.refreshingKeys.delete(key);
  }

  invalidatePrefix(prefix: string): void {
    for (const key of this.memory.keys()) {
      if (key.startsWith(prefix)) this.memory.delete(key);
    }
    this.sqlite.prepare(`DELETE FROM cache_entries WHERE key LIKE ?`).run(`${prefix}%`);
  }
}

/** Shared options for {@link refreshAndStore} and {@link refreshInBackground}. */
export interface RefreshOptions<T> {
  key: string;
  fetch: () => Promise<T>;
  serialize: (value: T) => string;
  deserialize: (serialized: string) => T;
  /** Reject values that are clearly invalid (e.g. a zero rate) so they
   * never replace a good cached entry. */
  isValid?: (value: T) => boolean;
  freshForMs: number;
  maxStaleMs: number;
  store: AnchorCacheStore;
  now: () => number;
}

/** A helper that runs `fetch`, validates the result, and stores it -- used
 * both for blocking misses (awaited) and background refreshes (fire and
 * forget). Returns the fetched value on success, or `undefined` when the
 * fetch failed or the value failed validation (the caller keeps serving
 * any stale value it already had). */
export async function refreshAndStore<T>(options: RefreshOptions<T>): Promise<T | undefined> {
  let value: T;
  try {
    value = await options.fetch();
  } catch {
    // Failed refresh: keep serving any stale value; the failure time is
    // implicit -- the entry stays stale until a later refresh succeeds.
    return undefined;
  }

  if (options.isValid && !options.isValid(value)) {
    // Reject clearly invalid values: never replace a good entry with a bad one.
    return undefined;
  }

  const serialized = options.serialize(value);
  const nowMs = options.now();
  options.store.store(options.key, serialized, options.freshForMs, options.maxStaleMs, nowMs);
  options.store.endRefresh(options.key);
  return value;
}

/** Fire-and-forget background refresh for a stale hit. Swallows all errors
 * so an unhandled rejection can't crash the process; the stale value keeps
 * being served until the next successful refresh. */
export function refreshInBackground<T>(options: RefreshOptions<T>): void {
  void refreshAndStore(options).catch(() => {
    // Background refresh failed: keep serving stale. Clear the refreshing
    // mark so a subsequent stale hit can start a new refresh.
    options.store.endRefresh(options.key);
  });
}
