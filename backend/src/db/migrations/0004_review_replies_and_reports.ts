import type { Database } from "better-sqlite3";

import { hasColumn } from "./baseline.js";
import type { Migration } from "./index.js";

/** Issue #358: a shop's public reply, an admin's hide, and review reports. */
export const migration: Migration = {
  version: 4,
  up(sqlite: Database): void {
    const columns = [
      ["reply_text", "TEXT"],
      ["reply_at", "INTEGER"],
      ["reply_updated_at", "INTEGER"],
      ["hidden_at", "INTEGER"],
      ["hidden_reason", "TEXT"],
    ] as const;
    for (const [name, type] of columns) {
      if (!hasColumn(sqlite, "reviews", name)) sqlite.exec(`ALTER TABLE reviews ADD COLUMN ${name} ${type}`);
    }
    sqlite.exec(`CREATE TABLE IF NOT EXISTS review_reports (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL REFERENCES reviews(id),
      reported_by_wallet TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (review_id, reported_by_wallet)
    )`);
  },
};
