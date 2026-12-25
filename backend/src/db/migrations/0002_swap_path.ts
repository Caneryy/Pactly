/**
 * Issue #257: the quoted strict-receive swap path for a booking's balance.
 *
 * Adds the three nullable columns to `bookings` that store the quote the
 * client signs against: the path, the slippage-padded max send amount and
 * the quote's expiry. Declared in `schema.ts` as `swapQuotePath`,
 * `swapMaxSendAmount` and `swapExpiresAt`.
 */

import type { Database } from "better-sqlite3";

import { hasColumn } from "./baseline.js";
import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 2,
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
  },
};
