import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";

/** Issue #360: the origins each shop lets frame its booking widget. */
export const migration: Migration = {
  version: 9,
  up(sqlite: Database): void {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS shop_embed_origins (
      provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      origin TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider_profile_id, origin)
    )`);
  },
};
