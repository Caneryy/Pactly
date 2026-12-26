/**
 * Issue #257: the quoted strict-receive swap path for a booking's balance.
 *
 * Adds the nullable columns to `bookings` that store the quote the client
 * signs against: the path, the slippage-padded max send amount, the quote's
 * expiry, and the hash of the built envelope the client may submit. Declared
 * in `schema.ts` as `swapQuotePath`, `swapMaxSendAmount`, `swapExpiresAt`
 * and `swapBuiltHash`.
 */

import type { Database } from "better-sqlite3";

import { hasColumn } from "./baseline.js";
import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 4,
  up(sqlite: Database): void {
    if (!hasColumn(sqlite, "bookings", "swap_quote_path")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN swap_quote_path TEXT`);
    }
    if (!hasColumn(sqlite, "bookings", "swap_max_send_amount")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN swap_max_send_amount TEXT`);
    }
    if (!hasColumn(sqlite, "bookings", "swap_expires_at")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN swap_expires_at INTEGER`);
    }
    if (!hasColumn(sqlite, "bookings", "swap_built_hash")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN swap_built_hash TEXT`);
    }
  },
};
