/**
 * Issues #277, #278, #280: the booking stream's event log, the outbound
 * notification queue with per-wallet preferences, and the reconciler
 * anomalies listed on the admin operations page. Declared in `schema.ts` as
 * `streamEvents`, `notifications`, `notificationPreferences` and
 * `reconcilerAnomalies`.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 7,
  up(sqlite: Database): void {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS stream_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      recipient_wallet TEXT NOT NULL,
      recipient_address TEXT,
      kind TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_attempt_at INTEGER,
      delivered_at INTEGER,
      last_error TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS notification_preferences (
      wallet_address TEXT NOT NULL,
      kind TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (wallet_address, kind)
    )`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS reconciler_anomalies (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      contract_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      ledger_seq TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      note TEXT,
      acknowledged_by TEXT,
      acknowledged_at INTEGER,
      created_at INTEGER NOT NULL
    )`);
  },
};
