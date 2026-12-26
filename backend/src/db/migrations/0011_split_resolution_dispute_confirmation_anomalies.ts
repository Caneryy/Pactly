/**
 * Issue #245: a dispute resolution may split the deposit between the client
 * and the provider, so the decision row carries both amounts.
 *
 * Issue #247: a dispute opening is only confirmed once the reconciler sees
 * the chain's own `disputed` action. Existing rows written by the old
 * submit-time path are confirmed only when a matching `disputed` processed
 * event exists; the rest are marked unconfirmed (never deleted) and the
 * cancellation counts they raised are corrected.
 *
 * Issue #246: a booking whose slot was taken by someone else while its
 * escrow funded is marked conflicted.
 *
 * Issue #248: reconciler anomalies are persisted, one row per escrow and
 * kind. Slot conflict reports are persisted too, replacing an in-memory set.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";
import { hasColumn } from "./baseline.js";

/** Issues #246/#248: indexes these tables add on top of the baseline ones. */
export const ANOMALY_INDEXES: ReadonlyArray<{ name: string; sql: string; unique?: true }> = [
  // Issue #248: one anomaly row per escrow and kind.
  { name: "idx_escrow_anomalies_contract_kind", sql: "ON escrow_anomalies(contract_id, kind)", unique: true },
  { name: "idx_escrow_anomalies_open", sql: "ON escrow_anomalies(resolved_at, last_seen_at)" },
  // Issue #246: one persisted report per slot conflict pair.
  {
    name: "idx_slot_conflict_reports_pair",
    sql: "ON slot_conflict_reports(slot_id, booking_id_a, booking_id_b)",
    unique: true,
  },
];

/** Also run on every open, like the baseline's own index self-heal. */
export function ensureAnomalyIndexes(sqlite: Database): void {
  for (const index of ANOMALY_INDEXES) {
    sqlite.exec(`CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${index.name} ${index.sql}`);
  }
}

function hasTable(sqlite: Database, table: string): boolean {
  const row = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name: string } | undefined;
  return row !== undefined;
}

export const migration: Migration = {
  version: 11,
  up(sqlite: Database): void {
    // A very old fixture can be stamped at version 1 without a table a later
    // story introduced; every step below is guarded on its table existing.
    const hasResolutions = hasTable(sqlite, "escrow_dispute_resolutions");
    const hasOpenings = hasTable(sqlite, "escrow_dispute_openings");
    if (hasResolutions && !hasColumn(sqlite, "escrow_dispute_resolutions", "client_amount")) {
      sqlite.exec(`ALTER TABLE escrow_dispute_resolutions ADD COLUMN client_amount TEXT`);
    }
    if (hasResolutions && !hasColumn(sqlite, "escrow_dispute_resolutions", "provider_amount")) {
      sqlite.exec(`ALTER TABLE escrow_dispute_resolutions ADD COLUMN provider_amount TEXT`);
    }
    if (hasOpenings && !hasColumn(sqlite, "escrow_dispute_openings", "confirmed_at")) {
      sqlite.exec(`ALTER TABLE escrow_dispute_openings ADD COLUMN confirmed_at INTEGER`);
    }
    if (hasTable(sqlite, "bookings") && !hasColumn(sqlite, "bookings", "conflicted_at")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN conflicted_at INTEGER`);
    }

    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS escrow_anomalies (
        id TEXT PRIMARY KEY,
        booking_id TEXT,
        contract_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        ledger_seq TEXT,
        occurrences INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        resolved_at INTEGER,
        acknowledged_at INTEGER,
        acknowledged_by TEXT,
        note TEXT
      );

      CREATE TABLE IF NOT EXISTS slot_conflict_reports (
        id TEXT PRIMARY KEY,
        slot_id TEXT NOT NULL,
        booking_id_a TEXT NOT NULL,
        booking_id_b TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
    `);
    ensureAnomalyIndexes(sqlite);

    // Issue #247: confirm the openings the chain already backed, and mark
    // every other one unconfirmed. Rows are kept, never deleted.
    if (hasOpenings) sqlite.exec(`
      UPDATE escrow_dispute_openings
      SET confirmed_at = opened_at
      WHERE confirmed_at IS NULL
        AND EXISTS (
          SELECT 1 FROM escrow_processed_events e
          WHERE e.booking_id = escrow_dispute_openings.booking_id
            AND e.lifecycle_action = 'disputed'
            AND e.contract_id = escrow_dispute_openings.contract_id
        )
    `);

    // Correct the cancellation counts the unconfirmed provider-cancel
    // openings raised, so a shop's public count matches confirmed evidence.
    // Old fixtures may predate those columns entirely.
    if (
      hasOpenings
      && hasTable(sqlite, "provider_profiles")
      && hasColumn(sqlite, "provider_profiles", "provider_cancellation_count")
      && hasColumn(sqlite, "bookings", "provider_cancellation_counted_at")
    ) {
      sqlite.exec(`
        UPDATE provider_profiles
        SET provider_cancellation_count = MAX(
          0,
          provider_cancellation_count - (
            SELECT COUNT(*) FROM escrow_dispute_openings o
            JOIN bookings b ON b.id = o.booking_id
            WHERE b.provider_profile_id = provider_profiles.id
              AND o.reason = 'provider-cancel'
              AND o.confirmed_at IS NULL
              AND b.provider_cancellation_counted_at IS NOT NULL
          )
        )
        WHERE id IN (
          SELECT b.provider_profile_id FROM escrow_dispute_openings o
          JOIN bookings b ON b.id = o.booking_id
          WHERE o.reason = 'provider-cancel' AND o.confirmed_at IS NULL
        )
      `);
      sqlite.exec(`
        UPDATE bookings
        SET provider_cancellation_counted_at = NULL
        WHERE id IN (
          SELECT booking_id FROM escrow_dispute_openings
          WHERE reason = 'provider-cancel' AND confirmed_at IS NULL
        )
      `);
    }
  },
};
