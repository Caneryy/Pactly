import type { Database } from "better-sqlite3";

import { hasColumn } from "./baseline.js";
import type { Migration } from "./index.js";

/** Issue #359: indexes staff members add on top of the baseline ones. The two
 * unique ones replace the old UNIQUE (provider_profile_id, starts_at) on
 * `availability_slots`, which every existing row already satisfies. */
export const STAFF_INDEXES: ReadonlyArray<{ name: string; sql: string; unique?: true }> = [
  { name: "idx_shop_staff_provider", sql: "ON shop_staff(provider_profile_id)" },
  // Panel access for a member signed in with their own wallet.
  { name: "idx_shop_staff_wallet", sql: "ON shop_staff(wallet_address)" },
  // Every slot listing reads one shop's slots by start time.
  { name: "idx_availability_slots_provider_start", sql: "ON availability_slots(provider_profile_id, starts_at)" },
  // One slot per calendar per start: the shop's own, and each member's.
  { name: "availability_slots_own_start", sql: "ON availability_slots(provider_profile_id, starts_at) WHERE staff_id IS NULL", unique: true },
  { name: "availability_slots_member_start", sql: "ON availability_slots(provider_profile_id, staff_id, starts_at) WHERE staff_id IS NOT NULL", unique: true },
  { name: "idx_bookings_staff_id", sql: "ON bookings(staff_id)" },
];

/** Also run on every open, like the baseline's own index self-heal. */
export function ensureStaffIndexes(sqlite: Database): void {
  for (const index of STAFF_INDEXES) {
    sqlite.exec(`CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${index.name} ${index.sql}`);
  }
}

export const migration: Migration = {
  version: 5,
  // The slot table is rebuilt, which SQLite only allows with foreign keys off.
  foreignKeysOff: true,
  up(sqlite: Database): void {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS shop_staff (
      id TEXT PRIMARY KEY,
      provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      display_name TEXT NOT NULL,
      bio TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      wallet_address TEXT,
      buffer_minutes INTEGER,
      minimum_notice_minutes INTEGER,
      created_at INTEGER NOT NULL,
      deactivated_at INTEGER
    )`);
    // The table-level UNIQUE cannot be dropped in place: create, copy, drop,
    // rename. Every row keeps its id, so every `bookings.slot_id` still
    // resolves, and gets a null `staff_id` (the shop's own calendar).
    if (!hasColumn(sqlite, "availability_slots", "staff_id")) {
      sqlite.exec(`CREATE TABLE availability_slots_rebuilt (
        id TEXT PRIMARY KEY,
        provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
        starts_at INTEGER NOT NULL,
        withdrawn_at INTEGER,
        created_at INTEGER NOT NULL,
        staff_id TEXT REFERENCES shop_staff(id)
      )`);
      sqlite.exec(`INSERT INTO availability_slots_rebuilt (id, provider_profile_id, starts_at, withdrawn_at, created_at)
        SELECT id, provider_profile_id, starts_at, withdrawn_at, created_at FROM availability_slots`);
      sqlite.exec(`DROP TABLE availability_slots`);
      sqlite.exec(`ALTER TABLE availability_slots_rebuilt RENAME TO availability_slots`);
    }
    if (!hasColumn(sqlite, "bookings", "staff_id")) {
      sqlite.exec(`ALTER TABLE bookings ADD COLUMN staff_id TEXT REFERENCES shop_staff(id)`);
    }
    ensureStaffIndexes(sqlite);
  },
};
