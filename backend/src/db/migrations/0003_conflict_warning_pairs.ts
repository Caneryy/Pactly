/** Create the persisted dedupe table used by conflict warnings. */
import type { Database } from "better-sqlite3";
import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 3,
  up(sqlite: Database): void {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS conflict_warning_pairs (
        slot_id TEXT NOT NULL,
        booking_id_a TEXT NOT NULL,
        booking_id_b TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_logged_at INTEGER NOT NULL,
        PRIMARY KEY (slot_id, booking_id_a, booking_id_b)
      );
    `);
  },
};
