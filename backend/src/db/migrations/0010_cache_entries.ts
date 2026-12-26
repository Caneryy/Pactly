/**
 * Issue #259: keyed cache entries for anchor discovery and price data
 * (rate, SEP-38 config, SEP-6 limits, stellar.toml, USDC asset).
 *
 * Each row holds a JSON-serialised value plus its fetch timestamp, freshness
 * period and max-stale window. Written and read through
 * `backend/src/cache/store.ts`, and declared in `schema.ts` as `cacheEntries`.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 10,
  up(sqlite: Database): void {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cache_entries (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        fetched_at_ms INTEGER NOT NULL,
        fresh_for_ms INTEGER NOT NULL,
        max_stale_ms INTEGER NOT NULL
      )
    `);
  },
};
