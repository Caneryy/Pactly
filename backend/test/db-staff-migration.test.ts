/**
 * Issue #359: a database created before staff existed keeps working, with
 * every row and every booking-to-slot link intact, and gains the new rules.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { runMigrations } from "../src/db/migrations.js";
import { closeDatabase, openTestDatabase, seedBooking, seedCategory, seedProviderProfile } from "./helpers.js";

/** Puts a freshly migrated database back into its pre-staff shape: the old
 * `availability_slots` table with its table-level UNIQUE, and no staff
 * columns. */
function downgradeToBeforeStaff(sqlite: ReturnType<typeof openTestDatabase>["sqlite"]): void {
  sqlite.pragma("foreign_keys = OFF");
  sqlite.exec(`DROP INDEX IF EXISTS availability_slots_member_start`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_bookings_staff_id`);
  sqlite.exec(`ALTER TABLE bookings DROP COLUMN staff_id`);
  sqlite.exec(`CREATE TABLE availability_slots_copy AS SELECT id, provider_profile_id, starts_at, withdrawn_at, created_at FROM availability_slots`);
  sqlite.exec(`DROP TABLE availability_slots`);
  sqlite.exec(`CREATE TABLE availability_slots (
    id TEXT PRIMARY KEY,
    provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
    starts_at INTEGER NOT NULL,
    withdrawn_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (provider_profile_id, starts_at)
  )`);
  sqlite.exec(`INSERT INTO availability_slots SELECT id, provider_profile_id, starts_at, withdrawn_at, created_at FROM availability_slots_copy`);
  sqlite.exec(`DROP TABLE availability_slots_copy`);
  sqlite.exec(`DROP TABLE shop_staff`);
  // Such a database is stamped with the baseline version only.
  sqlite.exec(`UPDATE schema_version SET version = 1`);
  sqlite.pragma("foreign_keys = ON");
}

test("upgrading a database with data keeps every slot and booking link, and lets two members share a start", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerId = await seedProviderProfile(result, { categoryId, isApproved: true });
    const bookingId = await seedBooking(result, { providerProfileId: providerId, slotStartsAt: 2_000_000_000 });
    result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at) VALUES ('s-open', ?, 2000003600, 1)`).run(providerId);
    downgradeToBeforeStaff(result.sqlite);
    assert.throws(
      () => result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at) VALUES ('dup', ?, 2000003600, 1)`).run(providerId),
      /UNIQUE/,
      "the old table really did forbid a second row for a start",
    );

    runMigrations(result.sqlite);

    const slots = result.sqlite.prepare(`SELECT id, starts_at, staff_id FROM availability_slots ORDER BY starts_at`).all() as Array<{ id: string; starts_at: number; staff_id: string | null }>;
    assert.equal(slots.length, 2);
    assert.ok(slots.every((slot) => slot.staff_id === null), "existing rows are the shop's own calendar");
    const booking = result.sqlite.prepare(`SELECT b.id, b.staff_id, s.starts_at FROM bookings b JOIN availability_slots s ON s.id = b.slot_id WHERE b.id = ?`).get(bookingId) as { starts_at: number; staff_id: string | null };
    assert.equal(booking.starts_at, 2_000_000_000, "the booking still points at its slot");
    assert.equal(booking.staff_id, null);
    assert.deepEqual(result.sqlite.pragma("foreign_key_check"), []);
    assert.equal(result.sqlite.pragma("foreign_keys", { simple: true }), 1, "foreign keys are back on");

    // The old rule still holds for the shop's own calendar...
    assert.throws(
      () => result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at) VALUES ('dup2', ?, 2000003600, 1)`).run(providerId),
      /UNIQUE/,
    );
    // ...and two members can share one.
    for (const [index, name] of ["m1", "m2"].entries()) {
      result.sqlite.prepare(`INSERT INTO shop_staff (id, provider_profile_id, display_name, created_at) VALUES (?, ?, ?, 1)`).run(name, providerId, name);
      result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at, staff_id) VALUES (?, ?, 2000003600, 1, ?)`).run(`ms${index}`, providerId, name);
    }
    assert.throws(
      () => result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at, staff_id) VALUES ('ms-dup', ?, 2000003600, 1, 'm1')`).run(providerId),
      /UNIQUE/,
      "one slot per member per start",
    );
  } finally {
    closeDatabase(result);
  }
});

test("running the migrations again is a no-op", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerId = await seedProviderProfile(result, { categoryId, isApproved: true });
    result.sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, created_at) VALUES ('keep', ?, 2000003600, 1)`).run(providerId);
    runMigrations(result.sqlite);
    runMigrations(result.sqlite);
    assert.equal((result.sqlite.prepare(`SELECT count(*) AS n FROM availability_slots`).get() as { n: number }).n, 1);
    assert.deepEqual(result.sqlite.pragma("foreign_key_check"), []);
  } finally {
    closeDatabase(result);
  }
});
