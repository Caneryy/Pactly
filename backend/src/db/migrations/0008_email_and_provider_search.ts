/**
 * Issue #364: verified notification email addresses, per-kind unsubscribe
 * preferences and bounce/complaint notices. Issue #363: the Turkish-normalised
 * FTS5 index discovery search reads, filled here from the existing shops so
 * none of them drops out of text search.
 */

import type { Database } from "better-sqlite3";

import { normalizeSearchText } from "../../lib/searchText.js";
import type { Migration } from "./index.js";

export const EMAIL_INDEXES: ReadonlyArray<{ name: string; sql: string }> = [
  { name: "idx_email_addresses_wallet", sql: "ON email_addresses(wallet_address)" },
  { name: "idx_email_addresses_token", sql: "ON email_addresses(confirmation_token)" },
  { name: "idx_email_addresses_unsubscribe", sql: "ON email_addresses(unsubscribe_token)" },
  { name: "idx_email_notices_wallet", sql: "ON email_notices(wallet_address)" },
];

/** Also run on every open, like the baseline's own index self-heal. */
export function ensureEmailIndexes(sqlite: Database): void {
  for (const index of EMAIL_INDEXES) {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS ${index.name} ${index.sql}`);
  }
}

interface SearchSourceRow {
  id: string;
  display_name: string;
  title: string;
  bio: string;
  location: string;
  category_name: string | null;
}

export const migration: Migration = {
  version: 8,
  up(sqlite: Database): void {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS email_addresses (
      id TEXT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      email TEXT NOT NULL,
      normalized_email TEXT NOT NULL,
      locale TEXT NOT NULL DEFAULT 'en',
      confirmation_token TEXT,
      token_expires_at INTEGER,
      verified_at INTEGER,
      created_at INTEGER NOT NULL,
      last_sent_at INTEGER,
      disabled_at INTEGER,
      disabled_reason TEXT,
      unsubscribe_token TEXT NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS email_preferences (
      wallet_address TEXT NOT NULL,
      kind TEXT NOT NULL,
      unsubscribed_at INTEGER NOT NULL,
      PRIMARY KEY (wallet_address, kind)
    )`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS email_notices (
      id TEXT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      email TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      acknowledged_at INTEGER
    )`);
    ensureEmailIndexes(sqlite);

    sqlite.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS provider_search USING fts5(
      profile_id UNINDEXED,
      display_name,
      title,
      bio,
      location,
      category_name,
      tokenize = 'unicode61 remove_diacritics 2'
    )`);
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS provider_search_after_delete
      AFTER DELETE ON provider_profiles
      BEGIN
        DELETE FROM provider_search WHERE profile_id = OLD.id;
      END`);

    // Backfill: the same rows `rebuildProviderSearchIndexSync` writes.
    const profiles = sqlite
      .prepare(
        `SELECT p.id AS id, p.display_name AS display_name, p.title AS title, p.bio AS bio,
                p.location AS location, c.name AS category_name
         FROM provider_profiles p
         LEFT JOIN categories c ON c.id = p.category_id
         ORDER BY p.id`,
      )
      .all() as SearchSourceRow[];
    sqlite.exec(`DELETE FROM provider_search`);
    const insert = sqlite.prepare(
      `INSERT INTO provider_search (profile_id, display_name, title, bio, location, category_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const row of profiles) {
      insert.run(
        row.id,
        normalizeSearchText(row.display_name ?? ""),
        normalizeSearchText(row.title ?? ""),
        normalizeSearchText(row.bio ?? ""),
        normalizeSearchText(row.location ?? ""),
        normalizeSearchText(row.category_name ?? ""),
      );
    }
  },
};
