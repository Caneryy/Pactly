/**
 * FTS5 index for provider discovery (issue #363).
 *
 * `provider_search` stores Turkish-normalised copies of the searchable
 * fields (display name, title, bio, location, category name). Write paths
 * call {@link syncProviderSearchRow} / {@link syncProviderSearchRowSync};
 * {@link rebuildProviderSearchIndex} rebuilds every row from the source
 * tables. Search reads use parameterised `MATCH` expressions built by
 * `buildFtsMatchQuery`, never raw caller text in FTS syntax.
 */
import { sql } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import { buildFtsMatchQuery, normalizeSearchText } from "../lib/searchText.js";

interface SearchSourceRow {
  display_name: string;
  title: string;
  bio: string;
  location: string;
  category_name: string | null;
}

function loadSearchSourceRow(db: DbOrTx, profileId: string): SearchSourceRow | undefined {
  const rows = db.all<SearchSourceRow>(sql`
    SELECT
      p.display_name AS display_name,
      p.title AS title,
      p.bio AS bio,
      p.location AS location,
      c.name AS category_name
    FROM provider_profiles p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.id = ${profileId}
    LIMIT 1
  `);
  return rows[0];
}

function writeSearchRow(db: DbOrTx, profileId: string, row: SearchSourceRow): void {
  db.run(sql`DELETE FROM provider_search WHERE profile_id = ${profileId}`);
  db.run(sql`
    INSERT INTO provider_search (
      profile_id, display_name, title, bio, location, category_name
    ) VALUES (
      ${profileId},
      ${normalizeSearchText(row.display_name)},
      ${normalizeSearchText(row.title)},
      ${normalizeSearchText(row.bio)},
      ${normalizeSearchText(row.location)},
      ${normalizeSearchText(row.category_name ?? "")}
    )
  `);
}

export function syncProviderSearchRowSync(db: DbOrTx, profileId: string): void {
  const row = loadSearchSourceRow(db, profileId);
  if (!row) {
    db.run(sql`DELETE FROM provider_search WHERE profile_id = ${profileId}`);
    return;
  }
  writeSearchRow(db, profileId, row);
}

export async function syncProviderSearchRow(db: Db, profileId: string): Promise<void> {
  syncProviderSearchRowSync(db, profileId);
}

export interface ProviderSearchHit {
  profileId: string;
  rank: number;
}

/** Returns matching profile ids in FTS bm25 order (best first). */
export function searchProviderProfileIds(db: DbOrTx, rawQuery: string): ProviderSearchHit[] {
  const match = buildFtsMatchQuery(rawQuery);
  if (match.length === 0) return [];
  const rows = db.all<{ profile_id: string; rank: number }>(sql`
    SELECT
      profile_id,
      bm25(provider_search, 0.0, 10.0, 8.0, 2.0, 2.0, 4.0) AS rank
    FROM provider_search
    WHERE provider_search MATCH ${match}
    ORDER BY rank ASC, profile_id ASC
  `);
  return rows.map((row) => ({ profileId: row.profile_id, rank: row.rank }));
}

/** Rebuilds every FTS row from `provider_profiles` + `categories`. Returns
 * the number of indexed profiles. Safe to run against an existing database. */
export function rebuildProviderSearchIndexSync(db: DbOrTx): number {
  db.run(sql`DELETE FROM provider_search`);
  const profiles = db.all<SearchSourceRow & { id: string }>(sql`
    SELECT
      p.id AS id,
      p.display_name AS display_name,
      p.title AS title,
      p.bio AS bio,
      p.location AS location,
      c.name AS category_name
    FROM provider_profiles p
    LEFT JOIN categories c ON c.id = p.category_id
    ORDER BY p.id
  `);
  for (const row of profiles) {
    writeSearchRow(db, row.id, row);
  }
  return profiles.length;
}

export async function rebuildProviderSearchIndex(db: Db): Promise<number> {
  return rebuildProviderSearchIndexSync(db);
}

/** Query plan for the FTS read, exposed for the query-plan regression test. */
export function providerSearchQueryPlan(db: DbOrTx, rawQuery: string): string[] {
  const match = buildFtsMatchQuery(rawQuery);
  const rows = db.all<{ detail: string }>(sql`
    EXPLAIN QUERY PLAN
    SELECT profile_id, bm25(provider_search) AS rank
    FROM provider_search
    WHERE provider_search MATCH ${match}
  `);
  return rows.map((row) => row.detail);
}
