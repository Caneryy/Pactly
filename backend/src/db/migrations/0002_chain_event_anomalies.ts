/** Store unsupported or malformed contract events without mutating bookings. */
import type { Database } from "better-sqlite3";
import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 2,
  up(sqlite: Database): void {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS chain_event_anomalies (
        event_id TEXT PRIMARY KEY,
        ledger INTEGER NOT NULL,
        reason TEXT NOT NULL,
        booking_id TEXT,
        first_seen_at INTEGER NOT NULL
      );
    `);
  },
};
